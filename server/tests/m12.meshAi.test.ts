import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../app';
import type { StorageQuotas } from '../models/storageQuotas';
import type { DnsLookupFn } from '../services/urlSafety';
import { resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'mesh-ai-test-password-1';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_TIMEOUT_MS = 10000;

interface MeshAppConfig {
  aiFetch?: typeof fetch;
  meshAiFetch: typeof fetch;
  meshAiTimeoutMs?: number;
  meshAiPollIntervalMs?: number;
  dnsLookup?: DnsLookupFn;
  quotas?: StorageQuotas;
}

function createMeshTestApp(pool: Pool, config: MeshAppConfig): Express {
  return createApp({
    pool,
    sessionSecret: 'mesh-ai-test-session-secret',
    encryptionKey: TEST_ENCRYPTION_KEY,
    aiTimeoutMs: TEST_TIMEOUT_MS,
    aiFetch: config.aiFetch === undefined ? globalThis.fetch : config.aiFetch,
    meshAiFetch: config.meshAiFetch,
    meshAiTimeoutMs:
      config.meshAiTimeoutMs === undefined ? TEST_TIMEOUT_MS : config.meshAiTimeoutMs,
    meshAiPollIntervalMs:
      config.meshAiPollIntervalMs === undefined ? 10 : config.meshAiPollIntervalMs,
    dnsLookup: config.dnsLookup,
    quotas: config.quotas,
    disableRateLimit: true,
  });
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

function buildMinimalBinaryStl(): Buffer {
  const buffer = Buffer.alloc(84 + 50);
  buffer.writeUInt32LE(1, 80);
  buffer.writeFloatLE(0, 96);
  buffer.writeFloatLE(0, 100);
  buffer.writeFloatLE(0, 104);
  buffer.writeFloatLE(20, 108);
  buffer.writeFloatLE(0, 112);
  buffer.writeFloatLE(0, 116);
  buffer.writeFloatLE(0, 120);
  buffer.writeFloatLE(20, 124);
  buffer.writeFloatLE(15, 128);
  return buffer;
}

function buildMinimalGlb(): Buffer {
  const buf = Buffer.alloc(20);
  buf.write('glTF', 0, 'ascii');
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(20, 8);
  return buf;
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function readHeaderValue(headers: HeadersInit | undefined, name: string): string | null {
  if (headers === undefined) {
    return null;
  }
  return new Headers(headers).get(name);
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe('Milestone 12 organic 3D mesh generation API', () => {
  let pool: Pool;

  before(async () => {
    pool = await setupTestDatabase();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  after(async () => {
    await pool.end();
  });

  it('enforces authentication, ownership (404 for non-owners), and CSRF guards', async () => {
    let outboundCalls = 0;
    const spyFetch: typeof fetch = () => {
      outboundCalls += 1;
      return Promise.resolve(jsonResponse({ status: 'ok' }, 200));
    };
    const app = createMeshTestApp(pool, { meshAiFetch: spyFetch });

    // Unauthenticated requests -> 401
    assert.equal((await request(app).get('/api/settings/mesh-ai')).status, 401);
    assert.equal(
      (
        await request(app).put('/api/settings/mesh-ai').send({
          provider: 'meshy',
          baseUrl: 'https://api.meshy.ai',
          apiKey: 'msy_secret_12345678',
        })
      ).status,
      401,
    );
    assert.equal((await request(app).delete('/api/settings/mesh-ai/key')).status, 401);
    assert.equal((await request(app).post('/api/settings/mesh-ai/test')).status, 401);
    assert.equal(
      (await request(app).post('/api/projects/1/mesh-ai').send({ prompt: 'a cat' })).status,
      401,
    );

    const alice = await signUp(app, 'mesh_alice');
    const bob = await signUp(app, 'mesh_bob');
    const privateProjectId = await createProject(alice, 'Alice Private');
    const publicProjectId = await createProject(alice, 'Alice Public');
    assert.equal(
      (await alice.patch(`/api/projects/${publicProjectId}`).send({ visibility: 'public' })).status,
      200,
    );

    await bob.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://mesh.example.com',
      apiKey: '',
    });

    // Non-owner returns 404 for both private and public projects
    const privateAttempt = await bob
      .post(`/api/projects/${privateProjectId}/mesh-ai`)
      .send({ prompt: 'dragon' });
    assert.equal(privateAttempt.status, 404);

    const publicAttempt = await bob
      .post(`/api/projects/${publicProjectId}/mesh-ai`)
      .send({ prompt: 'dragon' });
    assert.equal(publicAttempt.status, 404);

    const invalidIdAttempt = await alice
      .post('/api/projects/not-a-number/mesh-ai')
      .send({ prompt: 'dragon' });
    assert.equal(invalidIdAttempt.status, 404);

    // Cross-origin CSRF blocked on settings and generate routes
    const csrfPut = await alice
      .put('/api/settings/mesh-ai')
      .set('Origin', 'https://evil.example.com')
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ provider: 'meshy', baseUrl: 'https://api.meshy.ai', apiKey: 'msy_12345678' });
    assert.equal(csrfPut.status, 403);

    const csrfGenerate = await alice
      .post(`/api/projects/${privateProjectId}/mesh-ai`)
      .set('Origin', 'https://evil.example.com')
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ prompt: 'dragon' });
    assert.equal(csrfGenerate.status, 403);

    assert.equal(outboundCalls, 0);
  });

  it('supports mesh AI settings CRUD, AES-256-GCM encryption, same-origin key preservation, cross-origin swap blocking, and key deletion', async () => {
    const app = createMeshTestApp(pool, { meshAiFetch: globalThis.fetch });
    const alice = await signUp(app, 'settings_alice');

    // Empty initially
    const initialRes = await alice.get('/api/settings/mesh-ai');
    assert.equal(initialRes.status, 200);
    assert.equal(initialRes.body.settings, null);

    // Delete key when unconfigured returns null
    const emptyDel = await alice.delete('/api/settings/mesh-ai/key');
    assert.equal(emptyDel.status, 200);
    assert.equal(emptyDel.body.settings, null);

    // Invalid provider rejected
    const badProvider = await alice.put('/api/settings/mesh-ai').send({
      provider: 'unknown_provider',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_key_12345678',
    });
    assert.equal(badProvider.status, 400);

    // Save Meshy settings with key
    const secretKey = 'msy_super_secret_key_9876';
    const saveRes = await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai///',
      apiKey: secretKey,
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.settings.provider, 'meshy');
    assert.equal(saveRes.body.settings.baseUrl, 'https://api.meshy.ai');
    assert.equal(saveRes.body.settings.hasKey, true);
    assert.equal(saveRes.body.settings.keyLast4, '9876');
    assert.equal(JSON.stringify(saveRes.body).includes(secretKey), false);

    // Verify encrypted at rest in Postgres (never plaintext)
    const dbRow = await pool.query<{ encrypted_api_key: string; api_key_last4: string }>(
      'SELECT encrypted_api_key, api_key_last4 FROM user_mesh_ai_settings',
    );
    assert.equal(dbRow.rows.length, 1);
    assert.equal(dbRow.rows[0].api_key_last4, '9876');
    assert.equal(dbRow.rows[0].encrypted_api_key.includes(secretKey), false);

    // Same-origin update with blank apiKey preserves stored key
    const sameOriginRes = await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai/custom',
      apiKey: '',
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal(sameOriginRes.body.settings.baseUrl, 'https://api.meshy.ai/custom');
    assert.equal(sameOriginRes.body.settings.hasKey, true);
    assert.equal(sameOriginRes.body.settings.keyLast4, '9876');

    // Cross-origin update with blank apiKey is blocked (400)
    const crossOriginSwap = await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://attacker.example.com',
      apiKey: '',
    });
    assert.equal(crossOriginSwap.status, 400);

    // Delete stored key
    const deleteRes = await alice.delete('/api/settings/mesh-ai/key');
    assert.equal(deleteRes.status, 200);
    assert.equal(deleteRes.body.settings.hasKey, false);
    assert.equal(deleteRes.body.settings.keyLast4, null);

    // After key deletion, switching origin with blank key succeeds (no key to exfiltrate)
    const afterDeleteSwitch = await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });
    assert.equal(afterDeleteSwitch.status, 200);
    assert.equal(afterDeleteSwitch.body.settings.provider, 'self_hosted');
    assert.equal(afterDeleteSwitch.body.settings.hasKey, false);
  });

  it('blocks SSRF targets on settings save and DNS-rebinding on connection test', async () => {
    const calledUrls: string[] = [];
    const spyFetch: typeof fetch = (input) => {
      calledUrls.push(String(input));
      return Promise.resolve(jsonResponse({ status: 'ok' }, 200));
    };
    const rebindDns: DnsLookupFn = async (hostname) => {
      if (hostname === 'rebind-imds.example.test') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      if (hostname === 'rebind-local.example.test') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const app = createMeshTestApp(pool, { meshAiFetch: spyFetch, dnsLookup: rebindDns });
    const alice = await signUp(app, 'ssrf_mesh');

    const alwaysBlocked = [
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://192.168.1.5',
      'https://169.254.169.254/latest/meta-data',
      'https://[::ffff:127.0.0.1]:8000',
      'https://[fc00::1]',
      'https://metadata',
      'https://foo.nip.io',
      'http://api.meshy.ai',
    ];
    for (const baseUrl of alwaysBlocked) {
      const res = await alice.put('/api/settings/mesh-ai').send({
        provider: 'self_hosted',
        baseUrl,
        apiKey: '',
      });
      assert.equal(res.status, 400, `expected 400 for SSRF URL ${baseUrl}`);
    }

    // Loopback blocked in production when ALLOW_LOCAL_AI_URLS is unset
    await withEnv({ NODE_ENV: 'production', ALLOW_LOCAL_AI_URLS: undefined }, async () => {
      for (const localUrl of ['http://127.0.0.1:8000', 'http://localhost:8000', 'http://[::1]:8000']) {
        const res = await alice.put('/api/settings/mesh-ai').send({
          provider: 'self_hosted',
          baseUrl: localUrl,
          apiKey: '',
        });
        assert.equal(res.status, 400, `loopback ${localUrl} must be blocked in production`);
      }
    });

    // Allowed when ALLOW_LOCAL_AI_URLS=true (exact loopback only)
    await withEnv({ ALLOW_LOCAL_AI_URLS: 'true' }, async () => {
      const okLocal = await alice.put('/api/settings/mesh-ai').send({
        provider: 'self_hosted',
        baseUrl: 'http://127.0.0.1:8000',
        apiKey: '',
      });
      assert.equal(okLocal.status, 200);

      const badZero = await alice.put('/api/settings/mesh-ai').send({
        provider: 'self_hosted',
        baseUrl: 'http://0.0.0.0:8000',
        apiKey: '',
      });
      assert.equal(badZero.status, 400);
    });

    // Request-time DNS rebinding to IMDS or loopback blocks outbound fetch
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://rebind-imds.example.test',
      apiKey: '',
    });
    const rebindRes = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(rebindRes.status, 400);

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://rebind-local.example.test',
      apiKey: '',
    });
    const localRebindRes = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(localRebindRes.status, 400);
    assert.deepEqual(calledUrls, []);
  });

  it('tests connectivity for self_hosted, meshy, and tripo, and redacts API keys on error', async () => {
    const secretKey = 'msy_live_secret_token_4242';
    const seenRequests: Array<{ url: string; auth: string | null }> = [];
    let forceErrorWithSecret = false;

    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const auth = readHeaderValue(init === undefined ? undefined : init.headers, 'authorization');
      seenRequests.push({ url, auth });

      if (forceErrorWithSecret) {
        return Promise.resolve(
          jsonResponse(
            {
              error: `Invalid API key ${secretKey} (encoded ${encodeURIComponent(secretKey)})`,
            },
            401,
          ),
        );
      }
      if (url === 'https://gpu.example.com/health') {
        return Promise.resolve(
          jsonResponse({ status: 'ok', device: 'cuda', gpu: 'RTX 4090' }, 200),
        );
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d?page_size=1') {
        return Promise.resolve(jsonResponse([], 200));
      }
      if (url === 'https://api.tripo3d.ai/v2/openapi/user/balance') {
        return Promise.resolve(jsonResponse({ code: 0, data: { balance: 250 } }, 200));
      }
      return Promise.resolve(jsonResponse({ error: 'Not found' }, 404));
    };

    const app = createMeshTestApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'test_conn_alice');

    // Unconfigured -> 400
    assert.equal((await alice.post('/api/settings/mesh-ai/test')).status, 400);

    // Self-hosted health check surfaces GPU/device info
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });
    const selfTest = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(selfTest.status, 200);
    assert.equal(selfTest.body.ok, true);
    assert.ok(String(selfTest.body.message).includes('RTX 4090'));

    // Meshy requires stored key -> 400 without key
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: '',
    });
    assert.equal((await alice.post('/api/settings/mesh-ai/test')).status, 400);

    // Meshy with key succeeds
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: secretKey,
    });
    const meshyTest = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(meshyTest.status, 200);
    assert.equal(meshyTest.body.ok, true);
    assert.equal(seenRequests[seenRequests.length - 1].auth, `Bearer ${secretKey}`);

    // Upstream error echoing API key is redacted
    forceErrorWithSecret = true;
    const redactedErr = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(redactedErr.status, 502);
    assert.equal(String(redactedErr.body.error).includes(secretKey), false);
    assert.equal(String(redactedErr.body.error).includes(encodeURIComponent(secretKey)), false);
    assert.ok(String(redactedErr.body.error).includes('[REDACTED]'));
    forceErrorWithSecret = false;

    // Tripo with key succeeds and surfaces balance
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'tripo',
      baseUrl: 'https://api.tripo3d.ai',
      apiKey: 'tsk_live_tripo_key_7777',
    });
    const tripoTest = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(tripoTest.status, 200);
    assert.equal(tripoTest.body.ok, true);
    assert.ok(String(tripoTest.body.message).includes('250'));
  });

  it('generates self_hosted STL meshes (text-only and image-to-3D), validates STL, and enforces storage quotas', async () => {
    const validStl = buildMinimalBinaryStl();
    const observedBodies: Array<Record<string, unknown>> = [];
    let returnInvalidStl = false;

    const stubFetch: typeof fetch = (input, init) => {
      assert.equal(String(input), 'https://gpu.example.com/generate');
      assert.equal(init === undefined ? undefined : init.method, 'POST');
      const parsed = JSON.parse(String(init === undefined ? '' : init.body)) as Record<
        string,
        unknown
      >;
      observedBodies.push(parsed);

      if (returnInvalidStl) {
        return Promise.resolve(
          new Response(Buffer.from('not-a-valid-stl-file', 'utf8'), {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
        );
      }
      return Promise.resolve(
        new Response(Uint8Array.from(validStl), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    };

    const app = createMeshTestApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'self_hosted_alice');
    const projectId = await createProject(alice, 'Organic Sculpt');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    // Neither prompt nor image -> 400
    assert.equal((await alice.post(`/api/projects/${projectId}/mesh-ai`).send({})).status, 400);

    // Control characters / lone surrogate / > 1000 chars -> 400
    assert.equal(
      (await alice.post(`/api/projects/${projectId}/mesh-ai`).send({ prompt: 'a\u0000b' })).status,
      400,
    );
    assert.equal(
      (await alice.post(`/api/projects/${projectId}/mesh-ai`).send({ prompt: 'a\ud800b' })).status,
      400,
    );
    assert.equal(
      (await alice.post(`/api/projects/${projectId}/mesh-ai`).send({ prompt: 'x'.repeat(1001) }))
        .status,
      400,
    );

    // 1. Text-only self_hosted generation -> 201 version + cadAsset
    const textGenRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: '  Low Poly Dragon!  ' });
    assert.equal(textGenRes.status, 201);
    assert.equal(textGenRes.body.kind, 'version');
    assert.equal(textGenRes.body.cadAsset.storedFormat, 'stl');
    assert.equal(textGenRes.body.cadAsset.sourceFormat, 'stl');
    assert.equal(textGenRes.body.cadAsset.originalFilename, 'low-poly-dragon.stl');
    assert.equal(textGenRes.body.cadAsset.triangleCount, 1);

    const cadAssetId = Number(textGenRes.body.cadAsset.cadAssetId);
    assert.equal(textGenRes.body.version.source, 'ai');
    assert.equal(textGenRes.body.version.prompt, 'Low Poly Dragon!');
    assert.ok(String(textGenRes.body.version.scadCode).includes(`import("cad_${cadAssetId}.stl");`));
    assert.equal(textGenRes.body.version.cadAssets.length, 1);
    assert.equal(textGenRes.body.version.cadAssets[0].cadAssetId, cadAssetId);
    assert.deepEqual(observedBodies[0], { prompt: 'Low Poly Dragon!', imageDataUrl: null });

    // 2. Image-to-3D self_hosted generation (image-only derives filename from reference image)
    const pngBytes = buildMinimalPng(16, 16);
    const imgUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', pngBytes, { filename: 'rasenshuriken-1.webp', contentType: 'image/png' });
    assert.equal(imgUpload.status, 201);
    const imageId = Number(imgUpload.body.image.imageId);

    const imgGenRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ referenceImageId: imageId });
    assert.equal(imgGenRes.status, 201);
    assert.equal(imgGenRes.body.kind, 'version');
    assert.equal(imgGenRes.body.cadAsset.originalFilename, 'rasenshuriken-1-3d.stl');
    assert.equal(observedBodies[1].prompt, null);
    assert.ok(String(observedBodies[1].imageDataUrl).startsWith('data:image/png;base64,'));
    assert.deepEqual(imgGenRes.body.version.images, [{ imageId, role: 'reference' }]);

    // Unusable reference image filename falls back to organic-mesh.stl
    const symbolImgUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', pngBytes, { filename: '!!!.png', contentType: 'image/png' });
    assert.equal(symbolImgUpload.status, 201);
    const symbolImgId = Number(symbolImgUpload.body.image.imageId);
    const fallbackNameRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ referenceImageId: symbolImgId });
    assert.equal(fallbackNameRes.status, 201);
    assert.equal(fallbackNameRes.body.cadAsset.originalFilename, 'organic-mesh.stl');

    // 3. Invalid STL from upstream -> 502
    returnInvalidStl = true;
    const badStlRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'broken mesh' });
    assert.equal(badStlRes.status, 502);
    returnInvalidStl = false;

    // 4. Storage quota enforcement -> 413
    const quotaApp = createMeshTestApp(pool, {
      meshAiFetch: stubFetch,
      quotas: {
        maxProjectsPerUser: 10,
        maxVersionsPerProject: 20,
        maxImagesPerProject: 10,
        maxCadAssetsPerProject: 10,
        maxUserStorageBytes: 200, // Already exceeded by existing STL + PNG
      },
    });
    const quotaAlice = request.agent(quotaApp);
    assert.equal(
      (
        await quotaAlice
          .post('/api/auth/login')
          .send({ username: 'self_hosted_alice', password: VALID_PASSWORD })
      ).status,
      200,
    );
    const quotaRes = await quotaAlice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'over quota mesh' });
    assert.equal(quotaRes.status, 413);
  });

  it('generates Meshy text-to-3D and image-to-3D GLBs with polling and blocks SSRF download URLs', async () => {
    const sampleGlb = buildMinimalGlb();
    const requestLog: Array<{ url: string; method: string; auth: string | null }> = [];
    let pollCount = 0;
    let glbDownloadUrl = 'https://assets.meshy.ai/models/dragon.glb?Expires=9999&Signature=ok';

    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const method = init !== undefined && init.method !== undefined ? init.method : 'GET';
      const auth = readHeaderValue(init === undefined ? undefined : init.headers, 'authorization');
      requestLog.push({ url, method, auth });

      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d' && method === 'POST') {
        const body = JSON.parse(String(init === undefined ? '' : init.body)) as Record<
          string,
          unknown
        >;
        assert.equal(body.mode, 'preview');
        assert.equal(body.ai_model, 'meshy-4');
        assert.equal(body.topology, 'triangle');
        pollCount = 0;
        return Promise.resolve(jsonResponse({ result: 'meshy-task-text-1' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/meshy-task-text-1') {
        pollCount += 1;
        if (pollCount === 1) {
          return Promise.resolve(jsonResponse({ status: 'IN_PROGRESS', progress: 40 }, 200));
        }
        return Promise.resolve(
          jsonResponse({ status: 'SUCCEEDED', model_urls: { glb: glbDownloadUrl } }, 200),
        );
      }
      if (url === 'https://api.meshy.ai/openapi/v2/image-to-3d' && method === 'POST') {
        const body = JSON.parse(String(init === undefined ? '' : init.body)) as Record<
          string,
          unknown
        >;
        assert.ok(String(body.image_url).startsWith('data:image/png;base64,'));
        assert.equal(body.should_texture, false);
        assert.equal(body.topology, 'triangle');
        return Promise.resolve(jsonResponse({ result: 'meshy-task-img-2' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/image-to-3d/meshy-task-img-2') {
        return Promise.resolve(
          jsonResponse({ status: 'SUCCEEDED', model_urls: { glb: glbDownloadUrl } }, 200),
        );
      }
      if (url === glbDownloadUrl) {
        return Promise.resolve(
          new Response(Uint8Array.from(sampleGlb), {
            status: 200,
            headers: { 'Content-Type': 'model/gltf-binary' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: `Unexpected URL ${url}` }, 404));
    };

    const app = createMeshTestApp(pool, { meshAiFetch: stubFetch, meshAiPollIntervalMs: 5 });
    const alice = await signUp(app, 'meshy_alice');
    const projectId = await createProject(alice, 'Meshy Sculpt');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_live_test_key_1234',
    });

    // 1. Text-to-3D
    const textRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'Ceramic Owl Figurine' });
    assert.equal(textRes.status, 200);
    assert.equal(textRes.body.kind, 'glb');
    assert.equal(textRes.body.provider, 'meshy');
    assert.equal(textRes.body.filename, 'ceramic-owl-figurine.glb');
    assert.equal(textRes.body.promptLabel, 'Ceramic Owl Figurine');
    assert.equal(textRes.body.glbBase64, sampleGlb.toString('base64'));
    // Asset CDN download must NOT leak Bearer API key
    const downloadReq = requestLog.find((entry) => entry.url === glbDownloadUrl);
    assert.ok(downloadReq !== undefined);
    assert.equal(downloadReq.auth, null);

    // 2. Image-to-3D
    const imgUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', buildMinimalPng(12, 12), { filename: 'owl.png', contentType: 'image/png' });
    assert.equal(imgUpload.status, 201);
    const imageId = Number(imgUpload.body.image.imageId);

    const imgRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'Stylized owl', referenceImageId: imageId });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.body.kind, 'glb');
    assert.equal(imgRes.body.provider, 'meshy');
    assert.equal(imgRes.body.filename, 'stylized-owl.glb');
    assert.equal(imgRes.body.glbBase64, sampleGlb.toString('base64'));

    // Image-only remote GLB derives filename from reference image
    const imgOnlyRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ referenceImageId: imageId });
    assert.equal(imgOnlyRes.status, 200);
    assert.equal(imgOnlyRes.body.kind, 'glb');
    assert.equal(imgOnlyRes.body.filename, 'owl-3d.glb');

    // 3. Download URL SSRF (AWS IMDS 169.254.169.254) -> blocked with 400 and never fetched!
    glbDownloadUrl = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/';
    const ssrfRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'ssrf probe' });
    assert.equal(ssrfRes.status, 400);
    assert.equal(
      requestLog.some((entry) => entry.url.includes('169.254.169.254')),
      false,
      'must never fetch blocked IMDS download URL',
    );
  });

  it('generates Tripo3D text-to-3D and image-to-3D GLBs (multipart upload + polling) and blocks SSRF download URLs', async () => {
    const sampleGlb = buildMinimalGlb();
    const requestLog: Array<{ url: string; method: string; auth: string | null }> = [];
    let pollCount = 0;
    let outputPayload: Record<string, string> = {
      model: 'https://cdn.tripo3d.ai/tasks/model.glb?token=abc',
    };

    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const method = init !== undefined && init.method !== undefined ? init.method : 'GET';
      const auth = readHeaderValue(init === undefined ? undefined : init.headers, 'authorization');
      requestLog.push({ url, method, auth });

      if (url === 'https://api.tripo3d.ai/v2/openapi/upload' && method === 'POST') {
        const contentType = readHeaderValue(
          init === undefined ? undefined : init.headers,
          'content-type',
        );
        assert.ok(contentType !== null && contentType.startsWith('multipart/form-data; boundary='));
        const bodyBytes = init === undefined ? undefined : init.body;
        assert.ok(bodyBytes instanceof Uint8Array);
        const bodyText = Buffer.from(bodyBytes).toString('latin1');
        assert.ok(bodyText.includes('name="file"'));
        assert.ok(bodyText.includes('Content-Type: image/png'));
        return Promise.resolve(
          jsonResponse({ code: 0, data: { image_token: 'tripo-img-tok-99' } }, 200),
        );
      }
      if (url === 'https://api.tripo3d.ai/v2/openapi/task' && method === 'POST') {
        const body = JSON.parse(String(init === undefined ? '' : init.body)) as Record<
          string,
          unknown
        >;
        pollCount = 0;
        if (body.type === 'image_to_model') {
          const fileObj = body.file as Record<string, unknown>;
          assert.equal(fileObj.type, 'png');
          assert.equal(fileObj.file_token, 'tripo-img-tok-99');
          assert.equal(body.texture, false);
          assert.equal(body.pbr, false);
          assert.equal(body.face_limit, 50000);
          return Promise.resolve(
            jsonResponse({ code: 0, data: { task_id: 'tripo-task-img' } }, 200),
          );
        }
        assert.equal(body.type, 'text_to_model');
        assert.equal(body.texture, false);
        assert.equal(body.pbr, false);
        assert.equal(body.face_limit, 50000);
        return Promise.resolve(
          jsonResponse({ code: 0, data: { task_id: 'tripo-task-text' } }, 200),
        );
      }
      if (
        url === 'https://api.tripo3d.ai/v2/openapi/task/tripo-task-text' ||
        url === 'https://api.tripo3d.ai/v2/openapi/task/tripo-task-img'
      ) {
        pollCount += 1;
        if (pollCount === 1) {
          return Promise.resolve(jsonResponse({ code: 0, data: { status: 'running' } }, 200));
        }
        return Promise.resolve(
          jsonResponse({ code: 0, data: { status: 'success', output: outputPayload } }, 200),
        );
      }
      if (url.startsWith('https://cdn.tripo3d.ai/')) {
        return Promise.resolve(
          new Response(Uint8Array.from(sampleGlb), {
            status: 200,
            headers: { 'Content-Type': 'model/gltf-binary' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: `Unexpected URL ${url}` }, 404));
    };

    const app = createMeshTestApp(pool, { meshAiFetch: stubFetch, meshAiPollIntervalMs: 5 });
    const alice = await signUp(app, 'tripo_alice');
    const projectId = await createProject(alice, 'Tripo Sculpt');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'tripo',
      baseUrl: 'https://api.tripo3d.ai',
      apiKey: 'tsk_live_tripo_5555',
    });

    // 1. Text-to-3D
    const textRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'Chess Knight' });
    assert.equal(textRes.status, 200);
    assert.equal(textRes.body.kind, 'glb');
    assert.equal(textRes.body.provider, 'tripo');
    assert.equal(textRes.body.filename, 'chess-knight.glb');
    assert.equal(textRes.body.glbBase64, sampleGlb.toString('base64'));
    const cdnDownload = requestLog.find((entry) => entry.url.startsWith('https://cdn.tripo3d.ai/'));
    assert.ok(cdnDownload !== undefined);
    assert.equal(cdnDownload.auth, null);

    // 2. Image-to-3D using pbr_model fallback
    outputPayload = { pbr_model: 'https://cdn.tripo3d.ai/tasks/pbr.glb' };
    const imgUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', buildMinimalPng(10, 10), { filename: 'knight.png', contentType: 'image/png' });
    assert.equal(imgUpload.status, 201);
    const imageId = Number(imgUpload.body.image.imageId);

    const imgRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ referenceImageId: imageId });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.body.kind, 'glb');
    assert.equal(imgRes.body.provider, 'tripo');
    assert.equal(imgRes.body.filename, 'knight-3d.glb');
    assert.equal(imgRes.body.glbBase64, sampleGlb.toString('base64'));

    // 3. Download URL SSRF -> 400 and never fetched
    outputPayload = { model: 'http://169.254.169.254/latest/meta-data' };
    const ssrfRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'ssrf tripo' });
    assert.equal(ssrfRes.status, 400);
    assert.equal(
      requestLog.some((entry) => entry.url.includes('169.254.169.254')),
      false,
    );
  });

  it('enforces per-user concurrency limit (max 2), reference image project ownership, and 2 MB reference cap', async () => {
    const validStl = buildMinimalBinaryStl();
    const pendingResolvers: Array<() => void> = [];
    let twoInFlightResolve: (() => void) | null = null;
    const twoInFlightPromise = new Promise<void>((resolve) => {
      twoInFlightResolve = resolve;
    });

    const slowFetch: typeof fetch = () => {
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(() => {
          resolve(
            new Response(Uint8Array.from(validStl), {
              status: 200,
              headers: { 'Content-Type': 'application/octet-stream' },
            }),
          );
        });
        if (pendingResolvers.length >= 2 && twoInFlightResolve !== null) {
          twoInFlightResolve();
          twoInFlightResolve = null;
        }
      });
    };

    const app = createMeshTestApp(pool, { meshAiFetch: slowFetch });
    const alice = await signUp(app, 'conc_alice');
    const projectA = await createProject(alice, 'Project A');
    const projectB = await createProject(alice, 'Project B');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    // Image from project B cannot be referenced in project A -> 400
    const imgB = await alice
      .post(`/api/projects/${projectB}/images`)
      .attach('file', buildMinimalPng(8, 8), { filename: 'other.png', contentType: 'image/png' });
    assert.equal(imgB.status, 201);
    const crossProjectRef = await alice
      .post(`/api/projects/${projectA}/mesh-ai`)
      .send({ referenceImageId: Number(imgB.body.image.imageId) });
    assert.equal(crossProjectRef.status, 400);

    // Oversized (> 2 MB) reference image -> 413
    const largeChunkData = Buffer.alloc(2.2 * 1024 * 1024, 0x42);
    const bigPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 0, 0, 0, 0])),
      pngChunk('tEXt', largeChunkData),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    const bigImgRes = await alice
      .post(`/api/projects/${projectA}/images`)
      .attach('file', bigPng, { filename: 'huge.png', contentType: 'image/png' });
    assert.equal(bigImgRes.status, 201);
    const oversizedRef = await alice
      .post(`/api/projects/${projectA}/mesh-ai`)
      .send({ referenceImageId: Number(bigImgRes.body.image.imageId) });
    assert.equal(oversizedRef.status, 413);

    // Max 2 concurrent in-flight mesh jobs per user -> 3rd gets 429
    const req1 = Promise.resolve(
      alice.post(`/api/projects/${projectA}/mesh-ai`).send({ prompt: 'Job 1' }),
    );
    const req2 = Promise.resolve(
      alice.post(`/api/projects/${projectA}/mesh-ai`).send({ prompt: 'Job 2' }),
    );
    await twoInFlightPromise;

    const req3 = await alice.post(`/api/projects/${projectA}/mesh-ai`).send({ prompt: 'Job 3' });
    assert.equal(req3.status, 429);

    for (const release of pendingResolvers) {
      release();
    }
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 201);
    assert.equal(res2.status, 201);
  });

  it('handles upstream timeouts (504), Meshy task failure with key redaction (502), and oversized GLB responses (502)', async () => {
    const secretKey = 'msy_fail_secret_key_8080';
    let mode: 'failed' | 'oversized' | 'timeout' = 'failed';

    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const signal = init === undefined ? undefined : init.signal;

      if (mode === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          if (signal !== undefined && signal !== null) {
            signal.addEventListener(
              'abort',
              () => {
                const err = new Error('Timed out');
                err.name = 'TimeoutError';
                reject(err);
              },
              { once: true },
            );
          }
        });
      }

      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'meshy-edge-task' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/meshy-edge-task') {
        if (mode === 'failed') {
          return Promise.resolve(
            jsonResponse(
              {
                status: 'FAILED',
                task_error: { message: `Quota error for ${secretKey}` },
              },
              200,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(
            {
              status: 'SUCCEEDED',
              model_urls: { glb: 'https://assets.meshy.ai/models/huge.glb' },
            },
            200,
          ),
        );
      }
      if (url === 'https://assets.meshy.ai/models/huge.glb') {
        return Promise.resolve(
          new Response(Uint8Array.from(buildMinimalGlb()), {
            status: 200,
            headers: {
              'Content-Type': 'model/gltf-binary',
              'Content-Length': String(16 * 1024 * 1024),
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'Unexpected URL' }, 404));
    };

    const app = createMeshTestApp(pool, {
      meshAiFetch: stubFetch,
      meshAiTimeoutMs: 120,
      meshAiPollIntervalMs: 5,
    });
    const alice = await signUp(app, 'edge_alice');
    const projectId = await createProject(alice, 'Edge Cases');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: secretKey,
    });

    // 1. FAILED task returns 502 and redacts API key
    mode = 'failed';
    const failRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'failing mesh' });
    assert.equal(failRes.status, 502);
    assert.equal(String(failRes.body.error).includes(secretKey), false);
    assert.ok(String(failRes.body.error).includes('[REDACTED]'));

    // 2. Oversized GLB (> 15 MB) rejected with 502
    mode = 'oversized';
    const oversizedRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'giant mesh' });
    assert.equal(oversizedRes.status, 502);

    // 3. Upstream timeout returns 504
    mode = 'timeout';
    const timeoutRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'slow mesh' });
    assert.equal(timeoutRes.status, 504);
  });

  it('logs Organic 3D usage separately from LLM usage, computes averageLatencyMs, redacts secrets, and isolates users', async () => {
    const validStl = buildMinimalBinaryStl();
    const sampleGlb = buildMinimalGlb();
    const meshySecret = 'msy_usage_secret_9999';
    const sensitivePrompt = 'PRIVATE_DRAGON_SCULPT_PROMPT_12345';
    let failNextMeshyText = false;

    const llmStubFetch: typeof fetch = () => {
      return Promise.resolve(
        jsonResponse(
          {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '```openscad\ncube([15, 15, 15]);\n```',
                },
              },
            ],
            usage: {
              prompt_tokens: 250,
              completion_tokens: 100,
            },
          },
          200,
        ),
      );
    };

    const meshStubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const method = init !== undefined && init.method !== undefined ? init.method : 'GET';

      if (url === 'https://gpu.example.com/generate' && method === 'POST') {
        return Promise.resolve(
          new Response(Uint8Array.from(validStl), {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
        );
      }
      if (url === 'https://api.meshy.ai/openapi/v2/image-to-3d' && method === 'POST') {
        return Promise.resolve(jsonResponse({ result: 'meshy-usage-img' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/image-to-3d/meshy-usage-img') {
        return Promise.resolve(
          jsonResponse(
            { status: 'SUCCEEDED', model_urls: { glb: 'https://assets.meshy.ai/models/owl.glb' } },
            200,
          ),
        );
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d' && method === 'POST') {
        if (failNextMeshyText) {
          return Promise.resolve(
            jsonResponse({ message: `Rejected API key ${meshySecret}` }, 500),
          );
        }
        return Promise.resolve(jsonResponse({ result: 'meshy-usage-txt' }, 202));
      }
      if (url === 'https://api.tripo3d.ai/v2/openapi/task' && method === 'POST') {
        return Promise.resolve(jsonResponse({ code: 0, data: { task_id: 'tripo-usage-1' } }, 200));
      }
      if (url === 'https://api.tripo3d.ai/v2/openapi/task/tripo-usage-1') {
        return Promise.resolve(
          jsonResponse(
            {
              code: 0,
              data: {
                status: 'success',
                output: { model: 'https://cdn.tripo3d.ai/models/hero.glb' },
              },
            },
            200,
          ),
        );
      }
      if (
        url === 'https://assets.meshy.ai/models/owl.glb' ||
        url === 'https://cdn.tripo3d.ai/models/hero.glb'
      ) {
        return Promise.resolve(
          new Response(Uint8Array.from(sampleGlb), {
            status: 200,
            headers: { 'Content-Type': 'model/gltf-binary' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: `Unexpected URL ${url}` }, 404));
    };

    const app = createMeshTestApp(pool, {
      aiFetch: llmStubFetch,
      meshAiFetch: meshStubFetch,
      meshAiPollIntervalMs: 5,
    });
    const alice = await signUp(app, 'usage_alice');
    const bob = await signUp(app, 'usage_bob');
    const projectId = await createProject(alice, 'Usage Tabs Project');

    // Validation 400s before provider execution must not log mesh usage rows
    assert.equal(
      (await alice.post(`/api/projects/${projectId}/mesh-ai`).send({ prompt: 'unconfigured' }))
        .status,
      400,
    );

    await alice.put('/api/settings/ai').send({
      baseUrl: 'https://llm.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-llm-usage-1234',
    });
    assert.equal(
      (await alice.post(`/api/projects/${projectId}/ai`).send({ prompt: 'Make a 15mm cube' }))
        .status,
      201,
    );

    // 1. Self-hosted Text-to-3D success
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });
    assert.equal((await alice.post(`/api/projects/${projectId}/mesh-ai`).send({})).status, 400);
    const selfRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: sensitivePrompt });
    assert.equal(selfRes.status, 201);

    // 2. Meshy Image-to-3D success
    const imgUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', buildMinimalPng(12, 12), { filename: 'ref.png', contentType: 'image/png' });
    assert.equal(imgUpload.status, 201);
    const imageId = Number(imgUpload.body.image.imageId);

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: meshySecret,
    });
    const meshyImgRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ referenceImageId: imageId });
    assert.equal(meshyImgRes.status, 200);

    // 3. Meshy Text-to-3D upstream error with secret redaction
    failNextMeshyText = true;
    const meshyErrRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: sensitivePrompt });
    assert.equal(meshyErrRes.status, 502);
    failNextMeshyText = false;

    // 4. Tripo3D Text-to-3D success
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'tripo',
      baseUrl: 'https://api.tripo3d.ai',
      apiKey: 'tsk_usage_tripo_5555',
    });
    const tripoRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'Chibi knight figurine' });
    assert.equal(tripoRes.status, 200);

    // Inspect DB rows directly to ensure zero raw prompt/image storage and full secret redaction
    const meshDbRows = await pool.query<{
      request_kind: string;
      prompt: string;
      model: string;
      status: string;
      raw_response: string | null;
      error_message: string | null;
      prompt_tokens: number | null;
      completion_tokens: number | null;
    }>(
      `SELECT request_kind, prompt, model, status, raw_response, error_message, prompt_tokens, completion_tokens
       FROM ai_requests
       WHERE project_id = $1 AND request_kind = 'mesh'
       ORDER BY ai_request_id ASC`,
      [projectId],
    );
    assert.equal(meshDbRows.rows.length, 4);
    for (const row of meshDbRows.rows) {
      assert.equal(row.request_kind, 'mesh');
      assert.equal(row.prompt, '');
      assert.equal(row.raw_response, null);
      assert.equal(row.prompt_tokens, null);
      assert.equal(row.completion_tokens, null);
      const serialized = JSON.stringify(row);
      assert.equal(serialized.includes(sensitivePrompt), false);
      assert.equal(serialized.includes('data:image/'), false);
      assert.equal(serialized.includes(meshySecret), false);
    }
    const errRow = meshDbRows.rows[2];
    assert.equal(errRow.status, 'error');
    assert.ok(errRow.error_message !== null && errRow.error_message.includes('[REDACTED]'));

    // Default and ?kind=llm return ONLY LLM rows
    const defaultUsage = await alice.get('/api/settings/ai/usage');
    assert.equal(defaultUsage.status, 200);
    const explicitLlmUsage = await alice.get('/api/settings/ai/usage?kind=llm');
    assert.equal(explicitLlmUsage.status, 200);
    assert.deepEqual(explicitLlmUsage.body, defaultUsage.body);
    assert.equal(defaultUsage.body.usage.totalRequests, 1);
    assert.equal(defaultUsage.body.usage.successCount, 1);
    assert.equal(defaultUsage.body.usage.errorCount, 0);
    assert.equal(defaultUsage.body.usage.totalPromptTokens, 250);
    assert.equal(defaultUsage.body.usage.totalCompletionTokens, 100);
    assert.equal(typeof defaultUsage.body.usage.averageLatencyMs, 'number');
    assert.equal(defaultUsage.body.usage.recent.length, 1);
    assert.equal(defaultUsage.body.usage.recent[0].model, 'gpt-4o-mini');

    // ?kind=mesh returns ONLY Organic 3D rows with averageLatencyMs
    const meshUsageRes = await alice.get('/api/settings/ai/usage?kind=mesh');
    assert.equal(meshUsageRes.status, 200);
    const meshUsage = meshUsageRes.body.usage as {
      totalRequests: number;
      successCount: number;
      errorCount: number;
      totalPromptTokens: number;
      totalCompletionTokens: number;
      averageLatencyMs: number | null;
      recent: Array<{
        model: string;
        status: string;
        promptTokens: number | null;
        completionTokens: number | null;
        durationMs: number;
      }>;
    };
    assert.equal(meshUsage.totalRequests, 4);
    assert.equal(meshUsage.successCount, 3);
    assert.equal(meshUsage.errorCount, 1);
    assert.equal(meshUsage.totalPromptTokens, 0);
    assert.equal(meshUsage.totalCompletionTokens, 0);
    assert.equal(typeof meshUsage.averageLatencyMs, 'number');
    assert.ok((meshUsage.averageLatencyMs as number) >= 0);
    assert.deepEqual(
      meshUsage.recent.map((entry) => ({ model: entry.model, status: entry.status })),
      [
        { model: 'Tripo3D (Text-to-3D)', status: 'success' },
        { model: 'Meshy (Text-to-3D)', status: 'error' },
        { model: 'Meshy (Image-to-3D)', status: 'success' },
        { model: 'Self-Hosted Hunyuan3D (Text-to-3D)', status: 'success' },
      ],
    );
    assert.equal(JSON.stringify(meshUsage).includes(meshySecret), false);
    assert.equal(JSON.stringify(meshUsage).includes(sensitivePrompt), false);

    // Invalid kind -> 400 JSON
    const badKindRes = await alice.get('/api/settings/ai/usage?kind=bogus');
    assert.equal(badKindRes.status, 400);
    assert.deepEqual(Object.keys(badKindRes.body), ['error']);

    // Cross-user isolation on ?kind=mesh
    const bobMeshUsage = await bob.get('/api/settings/ai/usage?kind=mesh');
    assert.equal(bobMeshUsage.status, 200);
    assert.deepEqual(bobMeshUsage.body, {
      usage: {
        totalRequests: 0,
        successCount: 0,
        errorCount: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        averageLatencyMs: null,
        recent: [],
      },
    });
  });

  it('preserves full upstream Mesh AI error details past 240 chars up to 1000 chars while stripping control chars and redacting secrets', async () => {
    const secretKey = 'self_secret_token_7788';
    const longGpuErrorTail =
      'unallocated. See documentation for Memory Management and PYTORCH_HIP_ALLOC_CONF.';
    const longGpuError =
      'Mesh generation failed: HIP out of memory. Tried to allocate 30.00 MiB. ' +
      'GPU 0 has a total capacity of 31.86 GiB of which 20.26 GiB is free. ' +
      'Of the allocated memory 9.63 GiB is allocated by PyTorch, and 277.70 MiB is reserved by PyTorch but ' +
      `\u0007token=${secretKey} ${longGpuErrorTail}`;
    assert.ok(longGpuError.length > 300, 'test fixture must exceed legacy 240-char cap');

    let returnOversized = false;
    const stubFetch: typeof fetch = () => {
      if (returnOversized) {
        return Promise.resolve(jsonResponse({ detail: 'Z'.repeat(1500) }, 500));
      }
      return Promise.resolve(jsonResponse({ detail: longGpuError }, 500));
    };

    const app = createMeshTestApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'long_err_alice');
    const projectId = await createProject(alice, 'Long Error Details');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: secretKey,
    });

    const longRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'detailed figurine' });
    assert.equal(longRes.status, 502);
    const longErrMsg = String(longRes.body.error);
    assert.ok(
      longErrMsg.includes(longGpuErrorTail),
      `upstream error past 240 chars must not be truncated mid-sentence, got: ${longErrMsg}`,
    );
    assert.equal(longErrMsg.includes('\u0007'), false, 'control chars must be stripped');
    assert.equal(longErrMsg.includes(secretKey), false, 'API key must be redacted');
    assert.ok(longErrMsg.includes('[REDACTED]'), 'redaction marker must be present');

    returnOversized = true;
    const hugeRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'oversized error' });
    assert.equal(hugeRes.status, 502);
    const hugeErrMsg = String(hugeRes.body.error);
    assert.equal(hugeErrMsg, `Mesh AI provider returned status 500: ${'Z'.repeat(1000)}`);
  });
});
