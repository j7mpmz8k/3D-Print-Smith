import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../app';
import { BadRequestError } from '../errors';
import { seedDatabase } from '../seed';
import { validateCadBuffer } from '../services/cadValidation';
import { createPinnedSafeFetch, type DnsLookupFn } from '../services/urlSafety';
import {
  createTestApp,
  createTestAppWithAi,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'redteam-password-1';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_AI_TIMEOUT_MS = 15000;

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
  buffer.writeFloatLE(10, 108);
  buffer.writeFloatLE(0, 112);
  buffer.writeFloatLE(0, 116);
  buffer.writeFloatLE(0, 120);
  buffer.writeFloatLE(10, 124);
  buffer.writeFloatLE(5, 128);
  return buffer;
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

describe('public-hosting security hardening regression suite', () => {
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

  it('[CRIT-1] sets trust proxy when configured and issues Secure session cookies behind HTTPS proxies', async () => {
    await withEnv({ NODE_ENV: 'production' }, async () => {
      const prodApp = createApp({
        pool,
        sessionSecret: 'prod-audit-session-secret-0123456789abcdef',
        encryptionKey: TEST_ENCRYPTION_KEY,
        aiTimeoutMs: TEST_AI_TIMEOUT_MS,
        aiFetch: globalThis.fetch,
        trustProxy: 1,
      });

      assert.equal(prodApp.get('trust proxy'), 1);

      const signupRes = await request(prodApp)
        .post('/api/auth/signup')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '203.0.113.42')
        .send({ username: 'proxyuser', password: VALID_PASSWORD });

      assert.equal(signupRes.status, 201);
      const cookies = signupRes.headers['set-cookie'];
      assert.ok(Array.isArray(cookies) && cookies.length > 0);
      const sidCookie = cookies.find((cookie) => cookie.startsWith('connect.sid='));
      assert.ok(sidCookie !== undefined, 'expected Secure connect.sid cookie behind trusted HTTPS proxy');
      assert.ok(sidCookie.includes('Secure'));
      assert.ok(sidCookie.includes('HttpOnly'));
      assert.ok(sidCookie.includes('SameSite=Lax'));
    });
  });

  it('[CRIT-2] blocks loopback/unspecified SSRF in production and suppresses raw non-JSON upstream error bodies', async () => {
    const observedEndpoints: string[] = [];
    const internalServiceBanner =
      'ERR wrong number of arguments for POST /chat/completions internal-admin-v2';
    const spyFetch: typeof fetch = (input) => {
      observedEndpoints.push(String(input));
      return Promise.resolve(
        new Response(internalServiceBanner, {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );
    };

    const prodAiApp = createTestAppWithAi(pool, spyFetch, TEST_AI_TIMEOUT_MS);
    const attacker = await signUp(prodAiApp, 'ssrf_local');

    await withEnv({ NODE_ENV: 'production', ALLOW_LOCAL_AI_URLS: undefined }, async () => {
      const loopbackTargets = [
        'http://127.0.0.1:5432',
        'http://127.0.0.2:6379',
        'http://localhost:9200',
        'http://0.0.0.0:3000',
        'http://[::1]:8080',
        'http://[::]:3000',
        'http://[::ffff:127.0.0.1]:8080',
        'http://2130706433:8080',
        'http://0x7f000001:8080',
        'https://127.0.0.1:5432',
        'https://localhost:9200',
      ];

      for (const baseUrl of loopbackTargets) {
        const saveRes = await attacker.put('/api/settings/ai').send({
          baseUrl,
          model: 'probe',
          apiKey: '',
        });
        assert.equal(
          saveRes.status,
          400,
          `loopback/unspecified target ${baseUrl} must be blocked in production`,
        );
      }

      // Remote https:// endpoint returning a non-JSON 500 banner must NOT leak body text in production.
      const validSave = await attacker.put('/api/settings/ai').send({
        baseUrl: 'https://api.example.com/v1',
        model: 'probe',
        apiKey: '',
      });
      assert.equal(validSave.status, 200);

      const testRes = await attacker.post('/api/settings/ai/test');
      assert.equal(testRes.status, 502);
      assert.equal(
        String(testRes.body.error).includes(internalServiceBanner),
        false,
        'production 502 must not reflect raw non-JSON upstream error banners',
      );
      assert.deepEqual(observedEndpoints, ['https://api.example.com/v1/chat/completions']);
    });

    // Even when local URLs are explicitly allowed, 0.0.0.0, [::], 127.0.0.2, and [::ffff:127.0.0.1] remain blocked.
    await withEnv({ ALLOW_LOCAL_AI_URLS: 'true' }, async () => {
      for (const alwaysBlocked of [
        'http://0.0.0.0:3000',
        'http://[::]:3000',
        'http://127.0.0.2:6379',
        'http://[::ffff:127.0.0.1]:8080',
      ]) {
        const res = await attacker.put('/api/settings/ai').send({
          baseUrl: alwaysBlocked,
          model: 'probe',
          apiKey: '',
        });
        assert.equal(res.status, 400, `${alwaysBlocked} must stay blocked even with ALLOW_LOCAL_AI_URLS=true`);
      }

      const okLocal = await attacker.put('/api/settings/ai').send({
        baseUrl: 'http://127.0.0.1:11434',
        model: 'local',
        apiKey: '',
      });
      assert.equal(okLocal.status, 200);
    });
  });

  it('[CRIT-2] blocks RFC1918, CGNAT/Alibaba IMDS, Oracle IMDS, IPv6 ULA, IPv4-compatible/NAT64, and single-label SSRF URLs', async () => {
    const attacker = await signUp(app, 'ssrf_ranges');

    const blockedInternalUrls = [
      'https://10.0.0.1/v1',
      'https://172.17.0.1:2375/v1',
      'https://192.168.1.1/v1',
      'https://100.100.100.200/latest/meta-data',
      'https://192.0.0.192/opc/v2',
      'https://198.18.0.1/v1',
      'https://224.0.0.1/v1',
      'https://240.0.0.1/v1',
      'https://[::ffff:10.0.0.1]/v1',
      'https://[::ffff:192.168.1.1]/v1',
      'https://[::169.254.169.254]/latest/meta-data',
      'https://[64:ff9b::169.254.169.254]/latest/meta-data',
      'https://[64:ff9b:1::1]/v1',
      'https://[100::1]/v1',
      'https://[2001:db8::1]/v1',
      'https://[2002:a9fe:a9fe::1]/v1',
      'https://[fc00::1]/v1',
      'https://[fd12:3456:789a::1]/v1',
      'https://[ff02::1]/v1',
      'https://metadata/computeMetadata/v1',
      'https://instance-data/latest/meta-data',
      'https://service.internal/v1',
      'https://printer.local/v1',
      'https://sub.localhost/v1',
    ];

    for (const baseUrl of blockedInternalUrls) {
      const response = await attacker.put('/api/settings/ai').send({
        baseUrl,
        model: 'probe',
        apiKey: '',
      });
      assert.equal(
        response.status,
        400,
        `internal/metadata SSRF vector ${baseUrl} must be rejected with 400`,
      );
    }
  });

  it('[CRIT-3] blocks wildcard DNS hostnames and DNS-rebinding targets via DNS lookup and pinned fetch', async () => {
    const requestedUrls: string[] = [];
    const spyFetch: typeof fetch = (input) => {
      requestedUrls.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ data: [{ id: 'should-never-reach' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const rebindingDnsLookup: DnsLookupFn = async (hostname) => {
      if (hostname === 'rebind-internal.example.test') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      if (hostname === 'rebind-loopback.example.test') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const aiApp = createApp({
      pool,
      sessionSecret: 'dns-test-secret',
      encryptionKey: TEST_ENCRYPTION_KEY,
      aiTimeoutMs: TEST_AI_TIMEOUT_MS,
      aiFetch: spyFetch,
      dnsLookup: rebindingDnsLookup,
      disableRateLimit: true,
    });
    const attacker = await signUp(aiApp, 'ssrf_dns');

    // Wildcard IP DNS domains are blocked statically at save time.
    for (const baseUrl of [
      'https://meta.169.254.169.254.nip.io/latest/meta-data/iam',
      'https://169-254-169-254.sslip.io/latest/meta-data/iam',
      'https://127.0.0.1.xip.io/v1',
      'https://foo.localtest.me/v1',
      'https://bar.lvh.me/v1',
    ]) {
      const saveRes = await attacker.put('/api/settings/ai').send({
        baseUrl,
        model: 'probe',
        apiKey: '',
      });
      assert.equal(saveRes.status, 400, `wildcard DNS hostname ${baseUrl} must be rejected`);
    }

    // Attacker domain resolving to cloud IMDS is blocked at request time before fetch executes.
    const saveImdsRebind = await attacker.put('/api/settings/ai').send({
      baseUrl: 'https://rebind-internal.example.test/v1',
      model: 'probe',
      apiKey: '',
    });
    assert.equal(saveImdsRebind.status, 200);

    const modelsRes = await attacker.get('/api/settings/ai/models');
    assert.equal(modelsRes.status, 400);
    assert.deepEqual(requestedUrls, [], 'DNS-rebinding IMDS host must never invoke outbound fetch');

    // Remote attacker domain resolving to 127.0.0.1 is also blocked (even in non-prod).
    const saveLoopbackRebind = await attacker.put('/api/settings/ai').send({
      baseUrl: 'https://rebind-loopback.example.test/v1',
      model: 'probe',
      apiKey: '',
    });
    assert.equal(saveLoopbackRebind.status, 200);
    const testRes = await attacker.post('/api/settings/ai/test');
    assert.equal(testRes.status, 400);
    assert.deepEqual(requestedUrls, [], 'remote domain resolving to loopback must never invoke fetch');

    // Direct pinned safe fetch rejects DNS-rebinding resolution with BadRequestError.
    const pinnedFetch = createPinnedSafeFetch(rebindingDnsLookup);
    await assert.rejects(
      () => pinnedFetch('https://rebind-internal.example.test/v1/models'),
      BadRequestError,
    );
  });

  it('[CRIT-4] validates SVG prolog/comments in linear O(n) time without ReDoS backtracking', () => {
    const hugeCommentPayload = Buffer.from(`${'<!--x-->'.repeat(2000)}Z`, 'utf8');
    const startMs = performance.now();
    assert.throws(() => validateCadBuffer(hugeCommentPayload, 'svg'), BadRequestError);
    const elapsedMs = performance.now() - startMs;
    assert.ok(
      elapsedMs < 50,
      `expected linear-time rejection (< 50 ms) on 2000 XML comments, took ${elapsedMs.toFixed(2)} ms`,
    );
  });

  it('[CRIT-5 & HIGH-2] enforces rate limiting on auth routes and concurrency/size caps on AI generation', async () => {
    const rateLimitedApp = createApp({
      pool,
      sessionSecret: 'rate-limit-secret',
      encryptionKey: TEST_ENCRYPTION_KEY,
      aiTimeoutMs: TEST_AI_TIMEOUT_MS,
      aiFetch: globalThis.fetch,
    });
    await signUp(rateLimitedApp, 'target_account');

    for (const attempt of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const loginRes = await request(rateLimitedApp)
        .post('/api/auth/login')
        .send({ username: 'target_account', password: `wrong-password-${attempt}` });
      assert.equal(loginRes.status, 401);
      assert.equal(loginRes.headers['ratelimit-limit'], '10');
    }

    const blockedLogin = await request(rateLimitedApp)
      .post('/api/auth/login')
      .send({ username: 'target_account', password: 'wrong-password-11' });
    assert.equal(blockedLogin.status, 429);
    assert.ok(Number(blockedLogin.headers['retry-after']) >= 1);

    // HIGH-2: AI concurrency limit (max 2 in-flight per user) + 2 MB per reference image cap.
    const resolvers: Array<() => void> = [];
    const slowFetch: typeof fetch = () => {
      return new Promise<Response>((resolve) => {
        resolvers.push(() => {
          resolve(
            new Response(
              JSON.stringify({
                choices: [{ message: { role: 'assistant', content: '```openscad\ncube(12);\n```' } }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        });
      });
    };

    const aiCapApp = createTestAppWithAi(pool, slowFetch, TEST_AI_TIMEOUT_MS);
    const user = await signUp(aiCapApp, 'ai_caps');
    const projectId = await createProject(user, 'AI Caps');
    await user.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-key-1234',
    });

    // Upload a 2.5 MB valid PNG (padded with an ancillary tEXt chunk) -> rejected when attached to AI.
    const largeChunkData = Buffer.alloc(2.5 * 1024 * 1024, 0x41);
    const largePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 0, 0, 0, 0])),
      pngChunk('tEXt', largeChunkData),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    const bigImgRes = await user
      .post(`/api/projects/${projectId}/images`)
      .attach('file', largePng, { filename: 'bigref.png', contentType: 'image/png' });
    assert.equal(bigImgRes.status, 201);
    const bigImageId = Number((bigImgRes.body.image as { imageId: number }).imageId);

    const oversizedRefAi = await user.post(`/api/projects/${projectId}/ai`).send({
      prompt: 'Use reference',
      referenceImageIds: [bigImageId],
    });
    assert.equal(oversizedRefAi.status, 413);

    // Launch 2 concurrent AI calls and verify a 3rd simultaneous call is rejected with 429.
    let twoInFlightResolve: (() => void) | null = null;
    const twoInFlightPromise = new Promise<void>((resolve) => {
      twoInFlightResolve = resolve;
    });
    const originalPush = resolvers.push.bind(resolvers);
    resolvers.push = (...items: Array<() => void>): number => {
      const nextLen = originalPush(...items);
      if (nextLen >= 2 && twoInFlightResolve !== null) {
        twoInFlightResolve();
        twoInFlightResolve = null;
      }
      return nextLen;
    };

    const req1 = Promise.resolve(user.post(`/api/projects/${projectId}/ai`).send({ prompt: 'Call 1' }));
    const req2 = Promise.resolve(user.post(`/api/projects/${projectId}/ai`).send({ prompt: 'Call 2' }));
    await twoInFlightPromise;

    const req3 = await user.post(`/api/projects/${projectId}/ai`).send({ prompt: 'Call 3' });
    assert.equal(req3.status, 429);

    for (const release of resolvers) {
      release();
    }
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 201);
    assert.equal(res2.status, 201);
  });

  it('[CRIT-6] enforces per-user storage and project quotas on uploads and SQL-side Remix cloning', async () => {
    const quotaApp = createApp({
      pool,
      sessionSecret: 'quota-secret',
      encryptionKey: TEST_ENCRYPTION_KEY,
      aiTimeoutMs: TEST_AI_TIMEOUT_MS,
      aiFetch: globalThis.fetch,
      disableRateLimit: true,
      quotas: {
        maxProjectsPerUser: 3,
        maxVersionsPerProject: 5,
        maxImagesPerProject: 3,
        maxCadAssetsPerProject: 3,
        maxUserStorageBytes: 450,
      },
    });

    const attacker = await signUp(quotaApp, 'storage_amp');
    const projectId = await createProject(attacker, 'Seed Bomb');

    const stlPayload = buildMinimalBinaryStl(); // 134 bytes
    const pngPayload = buildMinimalPng(16, 16); // 57 bytes

    const cadUpload = await attacker
      .post(`/api/projects/${projectId}/cad-assets`)
      .field('storedFormat', 'stl')
      .field('sourceFormat', 'stl')
      .attach('file', stlPayload, { filename: 'part.stl', contentType: 'model/stl' });
    assert.equal(cadUpload.status, 201);
    const cadAssetId = Number((cadUpload.body.cadAsset as { cadAssetId: number }).cadAssetId);

    const imgUpload = await attacker
      .post(`/api/projects/${projectId}/images`)
      .attach('file', pngPayload, { filename: 'tex.png', contentType: 'image/png' });
    assert.equal(imgUpload.status, 201);
    const imageId = Number((imgUpload.body.image as { imageId: number }).imageId);

    const versionRes = await attacker.post(`/api/projects/${projectId}/versions`).send({
      scadCode: `import("cad_${cadAssetId}.stl"); surface(file = "img_${imageId}.png");`,
      source: 'manual',
      prompt: null,
    });
    assert.equal(versionRes.status, 201);
    const versionId = Number((versionRes.body.version as { versionId: number }).versionId);

    const thumbRes = await attacker
      .put(`/api/projects/${projectId}/versions/${versionId}/thumbnail`)
      .attach('thumbnail', pngPayload, { filename: 'thumb.png', contentType: 'image/png' });
    assert.equal(thumbRes.status, 200);

    const publishRes = await attacker
      .patch(`/api/projects/${projectId}`)
      .send({ visibility: 'public' });
    assert.equal(publishRes.status, 200);

    // First remix (191 + 191 = 382 <= 450 bytes) succeeds and clones assets & thumbnail in SQL.
    const firstRemix = await attacker
      .post(`/api/projects/${projectId}/remix`)
      .send({ versionId });
    assert.equal(firstRemix.status, 201);
    assert.equal(firstRemix.body.project.latestVersion.hasThumbnail, true);

    // Second remix (382 + 191 = 573 > 450 bytes) is blocked with 413 PayloadTooLargeError!
    const secondRemix = await attacker
      .post(`/api/projects/${projectId}/remix`)
      .send({ versionId });
    assert.equal(secondRemix.status, 413);

    // Project count quota (maxProjectsPerUser = 3): 3rd empty project succeeds, 4th returns 409.
    const thirdProject = await attacker.post('/api/projects').send({ title: 'Third' });
    assert.equal(thirdProject.status, 201);
    const fourthProject = await attacker.post('/api/projects').send({ title: 'Fourth' });
    assert.equal(fourthProject.status, 409);
  });

  it('[HIGH-1] blocks cross-origin CSRF multipart uploads, form-POST logout, and cross-site GET AI model fetches', async () => {
    let outboundCalls = 0;
    const spyFetch: typeof fetch = () => {
      outboundCalls += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    };

    const csrfApp = createTestAppWithAi(pool, spyFetch, TEST_AI_TIMEOUT_MS);
    const victim = await signUp(csrfApp, 'csrf_victim');
    const projectId = await createProject(victim, 'Victim Project');

    await victim.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-victim-secret-9999',
    });

    // 1. Cross-origin multipart/form-data image upload -> 403
    const crossOriginImageUpload = await victim
      .post(`/api/projects/${projectId}/images`)
      .set('Origin', 'https://evil-sibling.example.com')
      .set('Referer', 'https://evil-sibling.example.com/attack.html')
      .set('Sec-Fetch-Site', 'same-site')
      .attach('file', buildMinimalPng(8, 8), {
        filename: 'injected.png',
        contentType: 'image/png',
      });
    assert.equal(crossOriginImageUpload.status, 403);

    // 2. Cross-origin multipart/form-data CAD asset upload -> 403
    const crossOriginCadUpload = await victim
      .post(`/api/projects/${projectId}/cad-assets`)
      .set('Origin', 'https://evil-sibling.example.com')
      .set('Sec-Fetch-Site', 'same-site')
      .field('storedFormat', 'stl')
      .field('sourceFormat', 'stl')
      .attach('file', buildMinimalBinaryStl(), {
        filename: 'injected.stl',
        contentType: 'model/stl',
      });
    assert.equal(crossOriginCadUpload.status, 403);

    // 3. Top-level cross-site GET navigation to /api/settings/ai/models -> 403 and zero outbound calls
    const crossSiteGetModels = await victim
      .get('/api/settings/ai/models')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Sec-Fetch-Mode', 'navigate')
      .set('Sec-Fetch-Dest', 'document');
    assert.equal(crossSiteGetModels.status, 403);
    assert.equal(outboundCalls, 0);

    // 4. Plain HTML <form method="POST" enctype="text/plain"> logout CSRF -> 403
    const formLogout = await victim
      .post('/api/auth/logout')
      .set('Content-Type', 'text/plain')
      .send('csrf=1');
    assert.equal(formLogout.status, 403);

    // 5. Legacy browser (no Sec-Fetch-Site) with mismatched Origin -> 403
    const legacyCrossOrigin = await victim
      .post('/api/projects')
      .set('Origin', 'https://evil-sibling.example.com')
      .send({ title: 'Should Block' });
    assert.equal(legacyCrossOrigin.status, 403);

    // 6. Browser-guaranteed Sec-Fetch-Site: same-origin through a dev/TLS proxy (Origin differs from backend Host) -> 201
    const proxiedSameOrigin = await victim
      .post('/api/projects')
      .set('Origin', 'http://localhost:5173')
      .set('Sec-Fetch-Site', 'same-origin')
      .set('X-Requested-With', '3DPrintSmith')
      .send({ title: 'Proxied Template' });
    assert.equal(proxiedSameOrigin.status, 201);
  });

  it('[HIGH-3 & HIGH-4] randomizes demo password in production seed and serves SPA with WASM-aware CSP', async () => {
    await withEnv({ NODE_ENV: 'production', DEMO_USER_PASSWORD: undefined }, async () => {
      await seedDatabase(pool);
    });

    const attackerAgent = request.agent(app);
    const hardcodedLogin = await attackerAgent
      .post('/api/auth/login')
      .send({ username: 'demo', password: 'demo-password-123' });
    assert.equal(
      hardcodedLogin.status,
      401,
      'production seed must not allow login with hardcoded dev password demo-password-123',
    );

    const tempDist = mkdtempSync(join(tmpdir(), 'printsmith-dist-'));
    try {
      writeFileSync(join(tempDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
      const spaApp = createApp({
        pool,
        sessionSecret: 'spa-secret',
        encryptionKey: TEST_ENCRYPTION_KEY,
        aiTimeoutMs: TEST_AI_TIMEOUT_MS,
        aiFetch: globalThis.fetch,
        serveStaticDir: tempDist,
        disableRateLimit: true,
      });

      const rootRes = await request(spaApp).get('/');
      assert.equal(rootRes.status, 200);
      assert.ok(rootRes.text.includes('SPA'));
      const csp = String(rootRes.headers['content-security-policy']);
      assert.ok(csp.includes("'wasm-unsafe-eval'"), 'SPA CSP must permit WASM compilation');
      assert.ok(csp.includes("worker-src 'self'"), 'SPA CSP must permit same-origin Web Workers');
      assert.ok(csp.includes("object-src 'none'"));
      assert.ok(csp.includes("frame-ancestors 'none'"));

      const exploreRes = await request(spaApp).get('/explore');
      assert.equal(exploreRes.status, 200);
      assert.ok(exploreRes.text.includes('SPA'));
    } finally {
      rmSync(tempDist, { recursive: true, force: true });
    }
  });

  it('[MED-1] blocks SMIL active elements, data:image/svg+xml URIs, and CSS @import/external url() in uploaded SVGs', async () => {
    const alice = await signUp(app, 'svg_tester');
    const projectId = await createProject(alice, 'SVG Hardening Check');

    const blockedPayloads = [
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"><set attributeName="onload" to="alert(1)"/></rect></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://tracker.example/ping.css");</style><rect width="10" height="10"/></svg>',
      '<?xml version="1.0"?><?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="url(https://evil.example/track)"/></svg>',
    ];

    for (const [index, svg] of blockedPayloads.entries()) {
      const uploadRes = await alice
        .post(`/api/projects/${projectId}/cad-assets`)
        .field('storedFormat', 'svg')
        .field('sourceFormat', 'svg')
        .attach('file', Buffer.from(svg, 'utf8'), {
          filename: `vector_${index}.svg`,
          contentType: 'image/svg+xml',
        });
      assert.equal(uploadRes.status, 400, `active SVG payload #${index + 1} must be rejected`);
    }

    // Valid geometric SVG with local #id fragment <use> still uploads cleanly.
    const validLocalUseSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><defs><rect id="box_1" width="10" height="10"/></defs><use href="#box_1"/></svg>';
    const validUpload = await alice
      .post(`/api/projects/${projectId}/cad-assets`)
      .field('storedFormat', 'svg')
      .field('sourceFormat', 'svg')
      .attach('file', Buffer.from(validLocalUseSvg, 'utf8'), {
        filename: 'clean.svg',
        contentType: 'image/svg+xml',
      });
    assert.equal(validUpload.status, 201);
  });

  it('[MED-2] caps version scadCode at 256 KB with surrogate checks and rejects 16384x16384 PNG pixel bombs', async () => {
    const alice = await signUp(app, 'bounds_tester');
    const projectId = await createProject(alice, 'Bounds Hardening');

    const largeScad = `// ${'A'.repeat(300 * 1024)}\ncube(10);`;
    const starterRejected = await alice
      .post('/api/projects')
      .send({ title: 'Starter Cap', scadCode: largeScad });
    assert.equal(starterRejected.status, 400);

    const versionRejected = await alice.post(`/api/projects/${projectId}/versions`).send({
      scadCode: largeScad,
      source: 'manual',
      prompt: null,
    });
    assert.equal(versionRejected.status, 400);

    const emptyRejected = await alice.post(`/api/projects/${projectId}/versions`).send({
      scadCode: '   ',
      source: 'manual',
      prompt: null,
    });
    assert.equal(emptyRejected.status, 400);

    const surrogateRejected = await alice.post(`/api/projects/${projectId}/versions`).send({
      scadCode: '// bad\ud800surrogate\ncube(10);',
      source: 'manual',
      prompt: null,
    });
    assert.equal(surrogateRejected.status, 400);

    // 16384x16384 = 268 MP (> 16 MP cap) must be rejected.
    const tiny16kBomb = buildMinimalPng(16384, 16384);
    const bombUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', tiny16kBomb, {
        filename: 'decompression_bomb.png',
        contentType: 'image/png',
      });
    assert.equal(bombUpload.status, 400);

    // 4096x4096 = 16,777,216 pixels (exact 16 MP cap) is accepted.
    const maxAllowedPng = buildMinimalPng(4096, 4096);
    const validUpload = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', maxAllowedPng, {
        filename: 'max_ok.png',
        contentType: 'image/png',
      });
    assert.equal(validUpload.status, 201);
  });

  it('[MED-3 & MED-4] enforces https:// for remote AI URLs, sets strict API/private cache headers, and sets Secure on clearCookie in production', async () => {
    const alice = await signUp(app, 'transport_cache');
    const projectId = await createProject(alice, 'Private Cache Check');

    // 1. Cleartext http:// remote provider URL rejected with 400.
    const httpKeySave = await alice.put('/api/settings/ai').send({
      baseUrl: 'http://cleartext-provider.example.com/v1',
      model: 'remote-model',
      apiKey: 'sk-cleartext-secret-1234',
    });
    assert.equal(httpKeySave.status, 400);

    const uploadRes = await alice
      .post(`/api/projects/${projectId}/images`)
      .attach('file', buildMinimalPng(8, 8), { filename: 'private.png', contentType: 'image/png' });
    assert.equal(uploadRes.status, 201);
    const imageId = Number((uploadRes.body.image as { imageId: number }).imageId);

    // 2. Production Cache-Control, API CSP, and Secure clearCookie.
    await withEnv({ NODE_ENV: 'production' }, async () => {
      const projGet = await alice.get(`/api/projects/${projectId}`);
      assert.equal(projGet.status, 200);
      assert.equal(projGet.headers['cache-control'], 'no-store');
      assert.equal(
        projGet.headers['content-security-policy'],
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );

      const privateImgGet = await alice.get(`/api/images/${imageId}`);
      assert.equal(privateImgGet.status, 200);
      assert.equal(privateImgGet.headers['cache-control'], 'private, no-store');

      await alice.patch(`/api/projects/${projectId}`).send({ visibility: 'public' });
      const publicImgGet = await alice.get(`/api/images/${imageId}`);
      assert.equal(publicImgGet.status, 200);
      assert.equal(publicImgGet.headers['cache-control'], 'private, max-age=300');
      assert.equal(publicImgGet.headers.vary, 'Cookie');

      const logoutRes = await alice.post('/api/auth/logout');
      assert.equal(logoutRes.status, 200);
      const cookies = logoutRes.headers['set-cookie'];
      assert.ok(Array.isArray(cookies) && cookies.length > 0);
      const clearedSid = cookies.find((cookie) => cookie.startsWith('connect.sid='));
      assert.ok(clearedSid !== undefined);
      assert.equal(
        clearedSid.includes('Secure'),
        true,
        'res.clearCookie must include Secure when NODE_ENV === production',
      );
    });
  });

  it('[VERIFIED SAFE] resists IDOR, private-project existence oracles, and SQL injection payloads across endpoints', async () => {
    const alice = await signUp(app, 'alice_owner');
    const mallory = await signUp(app, 'mallory_attacker');

    const privateProjectId = await createProject(alice, 'Alice Confidential');
    const imgRes = await alice
      .post(`/api/projects/${privateProjectId}/images`)
      .attach('file', buildMinimalPng(8, 8), { filename: 'a.png', contentType: 'image/png' });
    const imageId = Number((imgRes.body.image as { imageId: number }).imageId);

    const cadRes = await alice
      .post(`/api/projects/${privateProjectId}/cad-assets`)
      .field('storedFormat', 'stl')
      .field('sourceFormat', 'stl')
      .attach('file', buildMinimalBinaryStl(), { filename: 'a.stl', contentType: 'model/stl' });
    const cadAssetId = Number((cadRes.body.cadAsset as { cadAssetId: number }).cadAssetId);

    const projectDetail = await alice.get(`/api/projects/${privateProjectId}`);
    const versionId = Number(
      (projectDetail.body.project as { latestVersion: { versionId: number } }).latestVersion
        .versionId,
    );
    await alice
      .put(`/api/projects/${privateProjectId}/versions/${versionId}/thumbnail`)
      .attach('thumbnail', buildMinimalPng(16, 16), {
        filename: 'thumb.png',
        contentType: 'image/png',
      });

    assert.deepEqual(
      (await mallory.get(`/api/projects/${privateProjectId}`)).body,
      (await mallory.get('/api/projects/999999')).body,
    );
    assert.deepEqual(
      (await mallory.patch(`/api/projects/${privateProjectId}`).send({ visibility: 'public' }))
        .body,
      (await mallory.patch('/api/projects/999999').send({ visibility: 'public' })).body,
    );
    assert.deepEqual(
      (await mallory.delete(`/api/projects/${privateProjectId}`)).body,
      (await mallory.delete('/api/projects/999999')).body,
    );
    assert.deepEqual(
      (await mallory.get(`/api/images/${imageId}`)).body,
      (await mallory.get('/api/images/999999')).body,
    );
    assert.deepEqual(
      (await mallory.get(`/api/cad-assets/${cadAssetId}`)).body,
      (await mallory.get('/api/cad-assets/999999')).body,
    );
    assert.deepEqual(
      (await mallory.get(`/api/versions/${versionId}/thumbnail`)).body,
      (await mallory.get('/api/versions/999999/thumbnail')).body,
    );

    const sqliExplore = await request(app)
      .get('/api/explore')
      .query({ search: "' OR visibility='private' -- %_\\" });
    assert.equal(sqliExplore.status, 200);
    assert.deepEqual(sqliExplore.body.projects, []);

    const sqliRoute = await mallory.get('/api/projects/1%20OR%201=1');
    assert.equal(sqliRoute.status, 404);

    const sqliLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: "' OR '1'='1' --", password: VALID_PASSWORD });
    assert.equal(sqliLogin.status, 401);
  });
});
