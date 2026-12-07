import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { ApiError, shouldShowAiSettingsLink } from '../../client/src/api/httpClient';
import { extractCustomizerParams } from '../../client/src/lib/scadParams';
import { createApp } from '../app';
import type { StorageQuotas } from '../models/storageQuotas';
import type { DnsLookupFn } from '../services/urlSafety';
import { resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'm12-challenge-password-1';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_TIMEOUT_MS = 10000;

interface ChallengeAppConfig {
  meshAiFetch?: typeof fetch;
  meshAiTimeoutMs?: number;
  meshAiPollIntervalMs?: number;
  dnsLookup?: DnsLookupFn;
  quotas?: StorageQuotas;
}

function createChallengeApp(pool: Pool, config: ChallengeAppConfig): Express {
  return createApp({
    pool,
    sessionSecret: 'm12-challenge-session-secret-0123456789abcdef',
    encryptionKey: TEST_ENCRYPTION_KEY,
    aiTimeoutMs: TEST_TIMEOUT_MS,
    aiFetch: globalThis.fetch,
    meshAiFetch: config.meshAiFetch,
    meshAiTimeoutMs:
      config.meshAiTimeoutMs === undefined ? TEST_TIMEOUT_MS : config.meshAiTimeoutMs,
    meshAiPollIntervalMs:
      config.meshAiPollIntervalMs === undefined ? 5 : config.meshAiPollIntervalMs,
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

function buildMinimalPng(width: number, height: number, extraPayloadBytes: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const chunks: Buffer[] = [signature, pngChunk('IHDR', header)];
  if (extraPayloadBytes > 0) {
    chunks.push(pngChunk('tEXt', Buffer.alloc(extraPayloadBytes, 0x61)));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function buildValidBinaryStl(): Buffer {
  const buffer = Buffer.alloc(84 + 50);
  buffer.write('PrintSmith binary STL', 0, 'ascii');
  buffer.writeUInt32LE(1, 80);
  buffer.writeFloatLE(0, 84);
  buffer.writeFloatLE(0, 88);
  buffer.writeFloatLE(1, 92);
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

function createChunkedOversizedStream(
  chunkBytes: number,
  totalChunks: number,
  stats: { chunksPulled: number; cancelled: boolean },
): ReadableStream<Uint8Array> {
  let emitted = 0;
  const template = new Uint8Array(chunkBytes);
  template.fill(0x5a);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted >= totalChunks) {
        controller.close();
        return;
      }
      emitted += 1;
      stats.chunksPulled = emitted;
      controller.enqueue(template);
    },
    cancel() {
      stats.cancelled = true;
    },
  });
}

describe('Milestone 12 adversarial challenge suite', () => {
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

  it('blocks presigned CDN SSRF vectors (IMDS, RFC1918, prod loopback, cleartext http, credentials, fragments, nip.io, DNS rebinding) and omits Authorization', async () => {
    const sampleGlb = buildMinimalGlb();
    const fetchedRequests: Array<{ url: string; auth: string | null }> = [];
    let nextDownloadUrl = 'https://cdn.meshy.example.com/models/ok.glb?Expires=9999&Sig=abc';

    const customDns: DnsLookupFn = async (hostname) => {
      switch (hostname) {
        case 'rebind-imds.cdn.example.com':
          return [{ address: '169.254.169.254', family: 4 }];
        case 'rebind-rfc1918.cdn.example.com':
          return [{ address: '10.0.0.1', family: 4 }];
        case 'rebind-loopback.cdn.example.com':
          return [{ address: '127.0.0.1', family: 4 }];
        case 'rebind-ipv6-imds.cdn.example.com':
          return [{ address: 'fd00:ec2::254', family: 6 }];
        case 'dual-stack-rebind.cdn.example.com':
          return [
            { address: '93.184.216.34', family: 4 },
            { address: '169.254.169.254', family: 4 },
          ];
        default:
          return [{ address: '93.184.216.34', family: 4 }];
      }
    };

    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const auth = readHeaderValue(init === undefined ? undefined : init.headers, 'authorization');
      fetchedRequests.push({ url, auth });

      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'task-ssrf-1' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/task-ssrf-1') {
        return Promise.resolve(
          jsonResponse({ status: 'SUCCEEDED', model_urls: { glb: nextDownloadUrl } }, 200),
        );
      }
      if (url === nextDownloadUrl) {
        return Promise.resolve(
          new Response(Uint8Array.from(sampleGlb), {
            status: 200,
            headers: { 'Content-Type': 'model/gltf-binary' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected' }, 404));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch, dnsLookup: customDns });
    const alice = await signUp(app, 'chal_ssrf_cdn');
    const projectId = await createProject(alice, 'SSRF Audit');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_secret_cdn_check_1234',
    });

    // Valid presigned HTTPS CDN URL succeeds and strips Authorization header
    const okRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'valid figurine' });
    assert.equal(okRes.status, 200);
    const cdnHit = fetchedRequests.find((item) => item.url === nextDownloadUrl);
    assert.ok(cdnHit !== undefined);
    assert.equal(cdnHit.auth, null, 'presigned CDN download must never carry Authorization');

    const maliciousDownloadUrls = [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/secret.glb',
      'https://192.168.1.10/secret.glb',
      'https://[fd00:ec2::254]/latest/meta-data',
      'https://[::ffff:169.254.169.254]/latest/meta-data',
      'http://cdn.meshy.example.com/cleartext.glb',
      'https://user:pass@cdn.meshy.example.com/auth.glb',
      'https://cdn.meshy.example.com/model.glb#fragment',
      'https://cdn.meshy.example.com/model.glb with-space',
      'https://169.254.169.254.nip.io/model.glb',
      'https://127.0.0.1.sslip.io/model.glb',
      'https://rebind-imds.cdn.example.com/model.glb',
      'https://rebind-rfc1918.cdn.example.com/model.glb',
      'https://rebind-loopback.cdn.example.com/model.glb',
      'https://rebind-ipv6-imds.cdn.example.com/model.glb',
      'https://dual-stack-rebind.cdn.example.com/model.glb',
    ];

    for (const badUrl of maliciousDownloadUrls) {
      fetchedRequests.length = 0;
      nextDownloadUrl = badUrl;
      const res = await alice
        .post(`/api/projects/${projectId}/mesh-ai`)
        .send({ prompt: 'probe download ssrf' });
      assert.equal(res.status, 400, `expected 400 for malicious download URL: ${badUrl}`);
      assert.equal(
        fetchedRequests.some((item) => item.url === badUrl),
        false,
        `must never issue outbound fetch to blocked download URL: ${badUrl}`,
      );
    }

    // Production loopback download URLs blocked when ALLOW_LOCAL_AI_URLS is unset
    await withEnv({ NODE_ENV: 'production', ALLOW_LOCAL_AI_URLS: undefined }, async () => {
      for (const prodLoopbackUrl of [
        'http://127.0.0.1:8085/model.glb',
        'https://127.0.0.1:8085/model.glb',
        'http://localhost:8085/model.glb',
        'http://[::1]:8085/model.glb',
      ]) {
        fetchedRequests.length = 0;
        nextDownloadUrl = prodLoopbackUrl;
        const res = await alice
          .post(`/api/projects/${projectId}/mesh-ai`)
          .send({ prompt: 'prod loopback probe' });
        assert.equal(res.status, 400, `expected 400 in production for ${prodLoopbackUrl}`);
        assert.equal(
          fetchedRequests.some((item) => item.url === prodLoopbackUrl),
          false,
        );
      }
    });
  });

  it('blocks 302 redirects to 169.254.169.254 through the real createPinnedSafeFetch transport', async () => {
    let redirectHits = 0;
    const localUpstream = http.createServer((req, res) => {
      if (req.url === '/health') {
        redirectHits += 1;
        res.writeHead(302, {
          Location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
        });
        res.end();
        return;
      }
      if (req.url === '/generate') {
        redirectHits += 1;
        res.writeHead(307, {
          Location: 'http://169.254.169.254/latest/meta-data/',
        });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      localUpstream.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = localUpstream.address() as AddressInfo;
      const upstreamBaseUrl = `http://127.0.0.1:${address.port}`;

      await withEnv({ ALLOW_LOCAL_AI_URLS: 'true' }, async () => {
        // Leave meshAiFetch undefined so createApp wires the real createPinnedSafeFetch
        const app = createChallengeApp(pool, {});
        const alice = await signUp(app, 'chal_real_redirect');
        const projectId = await createProject(alice, 'Redirect Audit');

        const saveRes = await alice.put('/api/settings/mesh-ai').send({
          provider: 'self_hosted',
          baseUrl: upstreamBaseUrl,
          apiKey: '',
        });
        assert.equal(saveRes.status, 200);

        const testRes = await alice.post('/api/settings/mesh-ai/test');
        assert.equal(testRes.status, 502);

        const genRes = await alice
          .post(`/api/projects/${projectId}/mesh-ai`)
          .send({ prompt: 'redirect probe' });
        assert.equal(genRes.status, 502);
        assert.equal(redirectHits, 2);
      });
    } finally {
      await new Promise<void>((resolve) => {
        localUpstream.close(() => resolve());
      });
    }
  });

  it('scrubs raw, URL-encoded, JSON-escaped, and HTML-escaped API keys across testConnection, generateSelfHostedStl, generateRemoteGlb, and thrown network errors', async () => {
    // Punctuation-rich key so raw, JSON-escaped (\" / \/), URL-encoded (%22%27%2F%26), and HTML-entity forms all differ
    const trickyKey = 'msy_key_"q\'/a&b<c>!99';
    const jsonEscaped = JSON.stringify(trickyKey).slice(1, -1);
    const slashEscaped = trickyKey.replace(/\//g, '\\/');
    const urlEncodedLower = encodeURIComponent(trickyKey).toLowerCase();
    const urlEncodedRfc3986 = encodeURIComponent(trickyKey).replace(
      /[!'()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    const htmlEscaped = trickyKey
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

    const leakPayload = `raw=${trickyKey} json=${jsonEscaped} slash=${slashEscaped} url=${urlEncodedLower} rfc=${urlEncodedRfc3986} html=${htmlEscaped}`;

    function assertFullyRedacted(errorText: string, context: string): void {
      assert.equal(errorText.includes(trickyKey), false, `${context}: leaked raw key`);
      assert.equal(errorText.includes(jsonEscaped), false, `${context}: leaked JSON-escaped key`);
      assert.equal(errorText.includes(slashEscaped), false, `${context}: leaked slash-escaped key`);
      assert.equal(
        errorText.toLowerCase().includes(urlEncodedLower),
        false,
        `${context}: leaked URL-encoded key`,
      );
      assert.equal(
        errorText.includes(urlEncodedRfc3986),
        false,
        `${context}: leaked RFC3986-encoded key`,
      );
      assert.equal(errorText.includes(htmlEscaped), false, `${context}: leaked HTML-escaped key`);
      assert.ok(errorText.includes('[REDACTED]'), `${context}: expected [REDACTED] marker`);
    }

    let failureMode: 'http_json' | 'network_throw' | 'tripo_envelope' | 'cdn_throw' = 'http_json';
    const stubFetch: typeof fetch = (input) => {
      const url = String(input);
      if (failureMode === 'network_throw') {
        return Promise.reject(new Error(`Socket failure for ${leakPayload}`));
      }
      if (failureMode === 'http_json') {
        return Promise.resolve(jsonResponse({ error: { message: leakPayload } }, 401));
      }
      if (failureMode === 'tripo_envelope') {
        return Promise.resolve(jsonResponse({ code: 2001, message: leakPayload }, 200));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'task-leak-cdn' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/task-leak-cdn') {
        return Promise.resolve(
          jsonResponse(
            { status: 'SUCCEEDED', model_urls: { glb: 'https://cdn.meshy.ai/m.glb' } },
            200,
          ),
        );
      }
      return Promise.reject(new Error(`CDN error echoing ${leakPayload}`));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'chal_redaction');
    const projectId = await createProject(alice, 'Redaction Audit');

    // 1. testConnection & generateRemoteGlb (meshy HTTP 401 + thrown network error + CDN throw)
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: trickyKey,
    });

    failureMode = 'http_json';
    const testHttpErr = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(testHttpErr.status, 502);
    assertFullyRedacted(String(testHttpErr.body.error), 'meshy testConnection HTTP 401');

    failureMode = 'network_throw';
    const testThrowErr = await alice.post('/api/settings/mesh-ai/test');
    assert.equal(testThrowErr.status, 502);
    assertFullyRedacted(String(testThrowErr.body.error), 'meshy testConnection network throw');

    failureMode = 'cdn_throw';
    const cdnThrowErr = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'cdn throw test' });
    assert.equal(cdnThrowErr.status, 502);
    assertFullyRedacted(String(cdnThrowErr.body.error), 'meshy CDN download throw');

    // 2. self_hosted generateSelfHostedStl with optional Bearer key
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: trickyKey,
    });

    failureMode = 'http_json';
    const selfHttpErr = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'self-hosted error' });
    assert.equal(selfHttpErr.status, 502);
    assertFullyRedacted(String(selfHttpErr.body.error), 'self_hosted HTTP error');

    failureMode = 'network_throw';
    const selfThrowErr = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'self-hosted throw' });
    assert.equal(selfThrowErr.status, 502);
    assertFullyRedacted(String(selfThrowErr.body.error), 'self_hosted network throw');

    // 3. tripo non-zero code envelope redaction
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'tripo',
      baseUrl: 'https://api.tripo3d.ai',
      apiKey: trickyKey,
    });
    failureMode = 'tripo_envelope';
    const tripoEnvErr = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'tripo envelope error' });
    assert.equal(tripoEnvErr.status, 502);
    assertFullyRedacted(String(tripoEnvErr.body.error), 'tripo envelope error');
  });

  it('validates settings inputs (short/long/control-char keys, malformed URLs) and encodes upstream taskIds against path traversal', async () => {
    const seenUrls: string[] = [];
    const sampleGlb = buildMinimalGlb();
    const stubFetch: typeof fetch = (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: '../../admin/secrets?x=1#frag' }, 202));
      }
      if (url.startsWith('https://api.meshy.ai/openapi/v2/text-to-3d/')) {
        return Promise.resolve(
          jsonResponse(
            { status: 'SUCCEEDED', model_urls: { glb: 'https://assets.meshy.ai/ok.glb' } },
            200,
          ),
        );
      }
      if (url === 'https://assets.meshy.ai/ok.glb') {
        return Promise.resolve(new Response(Uint8Array.from(sampleGlb), { status: 200 }));
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected' }, 404));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'chal_settings_val');
    const projectId = await createProject(alice, 'Task ID Encoding');

    const invalidInputs = [
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai', apiKey: 'short77' },
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai', apiKey: 'k'.repeat(513) },
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai', apiKey: 'bad key with spaces' },
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai', apiKey: 'bad_key\r\nX-Evil:1' },
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai?query=1', apiKey: 'msy_valid_123456' },
      { provider: 'meshy', baseUrl: 'https://api.meshy.ai#hash', apiKey: 'msy_valid_123456' },
      { provider: 'meshy', baseUrl: 'https://u:p@api.meshy.ai', apiKey: 'msy_valid_123456' },
      { provider: 'meshy', baseUrl: 'ftp://api.meshy.ai', apiKey: 'msy_valid_123456' },
    ];

    for (const payload of invalidInputs) {
      const res = await alice.put('/api/settings/mesh-ai').send(payload);
      assert.equal(res.status, 400, `expected 400 for invalid settings payload: ${JSON.stringify(payload)}`);
    }

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_valid_123456',
    });
    const genRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'encode task id' });
    assert.equal(genRes.status, 200);
    assert.equal(
      seenUrls[1],
      'https://api.meshy.ai/openapi/v2/text-to-3d/..%2F..%2Fadmin%2Fsecrets%3Fx%3D1%23frag',
      'malicious upstream taskId must remain URL-encoded inside the poll path segment',
    );
  });

  it('cancels > 25 MB self_hosted STL and > 15 MB remote GLB streams (with and without Content-Length) with 502', async () => {
    const stlStreamStats = { chunksPulled: 0, cancelled: false };
    const glbStreamStats = { chunksPulled: 0, cancelled: false };
    let useContentLengthHeader = false;

    const stubFetch: typeof fetch = (input) => {
      const url = String(input);
      if (url === 'https://gpu.example.com/generate') {
        if (useContentLengthHeader) {
          return Promise.resolve(
            new Response(Uint8Array.from(buildValidBinaryStl()), {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(25 * 1024 * 1024 + 1),
              },
            }),
          );
        }
        // 40 chunks * 1 MB = 40 MB (> 25 MB cap), without Content-Length!
        const stream = createChunkedOversizedStream(1024 * 1024, 40, stlStreamStats);
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
        );
      }

      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'stream-task' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/stream-task') {
        return Promise.resolve(
          jsonResponse(
            { status: 'SUCCEEDED', model_urls: { glb: 'https://assets.meshy.ai/huge.glb' } },
            200,
          ),
        );
      }
      if (url === 'https://assets.meshy.ai/huge.glb') {
        // 30 chunks * 1 MB = 30 MB (> 15 MB cap), without Content-Length!
        const stream = createChunkedOversizedStream(1024 * 1024, 30, glbStreamStats);
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'model/gltf-binary' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected' }, 404));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'chal_stream_bounds');
    const projectId = await createProject(alice, 'Stream Bounds');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    // 1. self_hosted > 25 MB with Content-Length -> 502
    useContentLengthHeader = true;
    const clRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'declared oversized stl' });
    assert.equal(clRes.status, 502);

    // 2. self_hosted > 25 MB chunked without Content-Length -> cancelled at 26th MB chunk & 502
    useContentLengthHeader = false;
    const chunkedStlRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'chunked oversized stl' });
    assert.equal(chunkedStlRes.status, 502);
    assert.equal(stlStreamStats.cancelled, true, 'oversized STL stream must be cancelled');
    assert.ok(
      stlStreamStats.chunksPulled <= 27,
      `must stop reading immediately past 25 MB (+1 highWaterMark chunk), pulled ${stlStreamStats.chunksPulled}/40`,
    );

    // 3. meshy > 15 MB chunked without Content-Length -> cancelled past 16th MB chunk & 502
    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_stream_cap_1234',
    });
    const chunkedGlbRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'chunked oversized glb' });
    assert.equal(chunkedGlbRes.status, 502);
    assert.equal(glbStreamStats.cancelled, true, 'oversized GLB stream must be cancelled');
    assert.ok(
      glbStreamStats.chunksPulled <= 17,
      `must stop reading immediately past 15 MB (+1 highWaterMark chunk), pulled ${glbStreamStats.chunksPulled}/30`,
    );
  });

  it('rejects corrupt, ASCII, 0-triangle, NaN-normal, Infinity-vertex, and zero-bbox self_hosted STLs with 502 and zero DB orphans', async () => {
    let nextBuffer: Buffer = Buffer.alloc(0);
    const stubFetch: typeof fetch = () => {
      return Promise.resolve(
        new Response(Uint8Array.from(nextBuffer), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'chal_corrupt_stl');
    const projectId = await createProject(alice, 'Corrupt STL Guard');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    const zeroTriStl = Buffer.alloc(84);
    zeroTriStl.writeUInt32LE(0, 80);

    const truncatedStl = Buffer.alloc(100);
    truncatedStl.writeUInt32LE(2, 80);

    const nanNormalStl = buildValidBinaryStl();
    nanNormalStl.writeFloatLE(Number.NaN, 84);

    const infVertexStl = buildValidBinaryStl();
    infVertexStl.writeFloatLE(Number.POSITIVE_INFINITY, 96);

    const zeroSizeStl = Buffer.alloc(84 + 50);
    zeroSizeStl.writeUInt32LE(1, 80);

    const asciiStl = Buffer.from(
      'solid cube\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid cube\n',
      'utf8',
    );

    const corruptPayloads = [
      Buffer.alloc(0),
      Buffer.from('<html>502 Bad Gateway</html>', 'utf8'),
      asciiStl,
      zeroTriStl,
      truncatedStl,
      nanNormalStl,
      infVertexStl,
      zeroSizeStl,
    ];

    for (const payload of corruptPayloads) {
      nextBuffer = payload;
      const res = await alice
        .post(`/api/projects/${projectId}/mesh-ai`)
        .send({ prompt: 'corrupt stl probe' });
      assert.equal(res.status, 502);
    }

    const cadAssetsRes = await alice.get(`/api/projects/${projectId}/cad-assets`);
    assert.equal(cadAssetsRes.status, 200);
    assert.deepEqual(cadAssetsRes.body.cadAssets, [], 'must leave zero cad_assets rows');

    const versionsRes = await alice.get(`/api/projects/${projectId}/versions`);
    assert.equal(versionsRes.status, 200);
    assert.equal(versionsRes.body.versions.length, 1, 'only starter version 1 must exist');
  });

  it('cleans up per-user concurrency slots after upstream errors and client disconnects without blocking other users', async () => {
    const validStl = buildValidBinaryStl();
    let releaseFirstTwo: (() => void) | null = null;
    let enteredCount = 0;
    let twoActiveResolve: (() => void) | null = null;
    const twoActivePromise = new Promise<void>((resolve) => {
      twoActiveResolve = resolve;
    });
    let abortedUpstreamCount = 0;
    let shouldFailUpstream = false;

    const controlledFetch: typeof fetch = (_input, init) => {
      if (shouldFailUpstream) {
        return Promise.resolve(jsonResponse({ error: 'GPU busy' }, 503));
      }
      const signal = init === undefined ? null : init.signal;
      enteredCount += 1;
      if (enteredCount === 2 && twoActiveResolve !== null) {
        twoActiveResolve();
        twoActiveResolve = null;
      }
      return new Promise<Response>((resolve, reject) => {
        if (signal !== null && signal !== undefined) {
          signal.addEventListener(
            'abort',
            () => {
              abortedUpstreamCount += 1;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }
        const prev = releaseFirstTwo;
        releaseFirstTwo = () => {
          if (prev !== null) {
            prev();
          }
          resolve(
            new Response(Uint8Array.from(validStl), {
              status: 200,
              headers: { 'Content-Type': 'application/octet-stream' },
            }),
          );
        };
      });
    };

    const app = createChallengeApp(pool, { meshAiFetch: controlledFetch });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const alice = await signUp(app, 'chal_conc_alice');
      const bob = await signUp(app, 'chal_conc_bob');
      const aliceProject = await createProject(alice, 'Alice Concurrency');
      const bobProject = await createProject(bob, 'Bob Concurrency');

      await alice.put('/api/settings/mesh-ai').send({
        provider: 'self_hosted',
        baseUrl: 'https://gpu.example.com',
        apiKey: '',
      });
      await bob.put('/api/settings/mesh-ai').send({
        provider: 'self_hosted',
        baseUrl: 'https://gpu.example.com',
        apiKey: '',
      });

      // Extract Alice's session cookie for raw client-disconnect sockets
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ username: 'chal_conc_alice', password: VALID_PASSWORD });
      assert.equal(loginRes.status, 200);
      const rawCookies = loginRes.headers['set-cookie'];
      assert.ok(Array.isArray(rawCookies) && rawCookies.length > 0);
      const cookieHeader = rawCookies[0].split(';')[0];

      // 1. Upstream failures must release concurrency slots cleanly
      shouldFailUpstream = true;
      for (const attempt of [1, 2, 3]) {
        const failRes = await alice
          .post(`/api/projects/${aliceProject}/mesh-ai`)
          .send({ prompt: `fail ${attempt}` });
        assert.equal(failRes.status, 502);
      }
      shouldFailUpstream = false;

      // 2. Open 2 raw in-flight HTTP requests for Alice, verify 3rd is 429 while Bob is NOT blocked, then abort both raw sockets!
      const openAbortedRequest = (): http.ClientRequest => {
        const payload = JSON.stringify({ prompt: 'disconnect test' });
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port,
          path: `/api/projects/${aliceProject}/mesh-ai`,
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
            'X-Requested-With': '3DPrintSmith',
            'Content-Length': Buffer.byteLength(payload),
          },
        });
        clientReq.on('error', () => {
          // Expected when destroying socket intentionally
        });
        clientReq.write(payload);
        clientReq.end();
        return clientReq;
      };

      const rawReq1 = openAbortedRequest();
      const rawReq2 = openAbortedRequest();
      await twoActivePromise;

      // Alice's 3rd concurrent job is rejected with 429
      const thirdAlice = await alice
        .post(`/api/projects/${aliceProject}/mesh-ai`)
        .send({ prompt: 'third job' });
      assert.equal(thirdAlice.status, 429);

      // Destroy both Alice sockets -> server res.on('close') must abort upstream & free slots
      rawReq1.destroy();
      rawReq2.destroy();

      let waitTicks = 0;
      while (abortedUpstreamCount < 2 && waitTicks < 50) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        waitTicks += 1;
      }
      assert.equal(abortedUpstreamCount, 2, 'client disconnect must abort both upstream requests');

      // Wait briefly for Express finally block to decrement inFlightByUser
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });

      // Now Alice and Bob can both complete fresh requests cleanly
      shouldFailUpstream = true;
      const aliceRecovered = await alice
        .post(`/api/projects/${aliceProject}/mesh-ai`)
        .send({ prompt: 'recovered after abort' });
      assert.equal(aliceRecovered.status, 502, 'Alice must no longer be stuck at 429 after abort');

      const bobRes = await bob
        .post(`/api/projects/${bobProject}/mesh-ai`)
        .send({ prompt: 'bob unaffected' });
      assert.equal(bobRes.status, 502, 'Bob must never be rate-limited by Alice');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('blocks invalid prompt/image inputs with zero outbound calls and neutralizes SCAD/filename injection payloads', async () => {
    let outboundCalls = 0;
    const validStl = buildValidBinaryStl();
    const stubFetch: typeof fetch = () => {
      outboundCalls += 1;
      return Promise.resolve(
        new Response(Uint8Array.from(validStl), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'chal_inject_alice');
    const bob = await signUp(app, 'chal_inject_bob');
    const aliceProject = await createProject(alice, 'Injection Guard');
    const bobProject = await createProject(bob, 'Bob Project');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    const bobImgRes = await bob
      .post(`/api/projects/${bobProject}/images`)
      .attach('file', buildMinimalPng(8, 8, 0), {
        filename: 'bob.png',
        contentType: 'image/png',
      });
    assert.equal(bobImgRes.status, 201);
    const bobImageId = Number(bobImgRes.body.image.imageId);

    const bigImgRes = await alice
      .post(`/api/projects/${aliceProject}/images`)
      .attach('file', buildMinimalPng(8, 8, 2 * 1024 * 1024 + 512), {
        filename: 'over2mb.png',
        contentType: 'image/png',
      });
    assert.equal(bigImgRes.status, 201);
    const bigImageId = Number(bigImgRes.body.image.imageId);

    // Invalid inputs -> 400 (or 413 for > 2 MB image) and ZERO outbound fetch calls
    const badBodies: Array<{ body: unknown; expectedStatus: number }> = [
      { body: {}, expectedStatus: 400 },
      { body: { prompt: '   \n\t  ' }, expectedStatus: 400 },
      { body: { prompt: 12345 }, expectedStatus: 400 },
      { body: { prompt: 'bad\u0000nul' }, expectedStatus: 400 },
      { body: { prompt: 'bad\u0007bell' }, expectedStatus: 400 },
      { body: { prompt: 'bad\u007fdel' }, expectedStatus: 400 },
      { body: { prompt: 'bad\u0085c1' }, expectedStatus: 400 },
      { body: { prompt: 'lone_high_\ud800' }, expectedStatus: 400 },
      { body: { prompt: 'lone_low_\udfff' }, expectedStatus: 400 },
      { body: { prompt: 'a'.repeat(1001) }, expectedStatus: 400 },
      { body: { referenceImageId: '1' }, expectedStatus: 400 },
      { body: { referenceImageId: 0 }, expectedStatus: 400 },
      { body: { referenceImageId: -3 }, expectedStatus: 400 },
      { body: { referenceImageId: 1.5 }, expectedStatus: 400 },
      { body: { referenceImageId: 999999 }, expectedStatus: 400 },
      { body: { referenceImageId: bobImageId }, expectedStatus: 400 },
      { body: { referenceImageId: bigImageId }, expectedStatus: 413 },
    ];

    for (const testCase of badBodies) {
      const res = await alice
        .post(`/api/projects/${aliceProject}/mesh-ai`)
        .send(testCase.body as object);
      assert.equal(res.status, testCase.expectedStatus);
    }
    assert.equal(outboundCalls, 0, 'rejected pre-flight inputs must make zero outbound calls');

    // Malicious prompt attempting SCAD comment breakout / code injection / path traversal
    const injectionPrompts = [
      {
        prompt: '../../evil/../../foo";\ncube([999,999,999]); //',
        expectedFilename: 'evil-foo-cube-999-999-999.stl',
      },
      {
        prompt: '../../../..',
        expectedFilename: 'organic-mesh.stl',
      },
      {
        prompt: '🐉🔥✨',
        expectedFilename: 'organic-mesh.stl',
      },
    ];

    for (const item of injectionPrompts) {
      const res = await alice
        .post(`/api/projects/${aliceProject}/mesh-ai`)
        .send({ prompt: item.prompt });
      assert.equal(res.status, 201);
      const scadCode = String(res.body.version.scadCode);
      const cadAssetId = Number(res.body.cadAsset.cadAssetId);
      assert.equal(res.body.cadAsset.originalFilename, item.expectedFilename);
      assert.equal(scadCode.includes('cube('), false, 'prompt must never inject into scadCode');
      assert.equal(scadCode.includes('..'), false, 'path traversal must never appear in scadCode');
      assert.ok(scadCode.includes(`import("cad_${cadAssetId}.stl");`));

      // Generated scale_factor wrapper must parse cleanly in OpenSCAD Customizer
      const params = extractCustomizerParams(scadCode);
      assert.equal(params.length, 1);
      assert.equal(params[0].name, 'scale_factor');
      assert.equal(params[0].kind, 'number');
    }
  });

  // ============================================================================
  // REAL DEFECT PROBES (Expected to FAIL until fixed in production code)
  // ============================================================================

  it('BUG probe: switching provider with a blank apiKey while an API key is stored must be rejected (400) rather than leaking the stored key to a different provider', async () => {
    const observedAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const stubFetch: typeof fetch = (input, init) => {
      const url = String(input);
      const auth = readHeaderValue(init === undefined ? undefined : init.headers, 'authorization');
      observedAuthHeaders.push({ url, auth });
      return Promise.resolve(jsonResponse({ status: 'ok', code: 0, data: { balance: 10 } }, 200));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'bug_provider_swap');

    const meshyKey = 'msy_secret_do_not_leak_9999';
    const initialSave = await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://gateway.example.com/meshy',
      apiKey: meshyKey,
    });
    assert.equal(initialSave.status, 200);
    assert.equal(initialSave.body.settings.hasKey, true);

    // Switching provider from 'meshy' to 'tripo' (or 'self_hosted') with blank apiKey
    // while a Meshy key is stored must NOT silently attach Meshy's secret key to Tripo/Self-Hosted!
    const swapToTripo = await alice.put('/api/settings/mesh-ai').send({
      provider: 'tripo',
      baseUrl: 'https://gateway.example.com/tripo',
      apiKey: '',
    });
    assert.equal(
      swapToTripo.status,
      400,
      'switching provider with blank apiKey while a key is stored must return 400 instead of reusing another provider key',
    );
  });

  it('BUG probe: self_hosted generation failing at version creation (e.g. maxVersionsPerProject quota) must not leak orphaned cad_assets rows', async () => {
    const validStl = buildValidBinaryStl();
    const stubFetch: typeof fetch = () => {
      return Promise.resolve(
        new Response(Uint8Array.from(validStl), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    };

    // Starter version 1 already fills maxVersionsPerProject = 1, while maxCadAssetsPerProject = 10 has room
    const app = createChallengeApp(pool, {
      meshAiFetch: stubFetch,
      quotas: {
        maxProjectsPerUser: 10,
        maxVersionsPerProject: 1,
        maxImagesPerProject: 10,
        maxCadAssetsPerProject: 10,
        maxUserStorageBytes: 50 * 1024 * 1024,
      },
    });
    const alice = await signUp(app, 'bug_orphan_cad');
    const projectId = await createProject(alice, 'Version Quota Orphan Probe');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'self_hosted',
      baseUrl: 'https://gpu.example.com',
      apiKey: '',
    });

    const genRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'orphan probe' });
    assert.equal(genRes.status, 409, 'expected 409 Conflict when version limit is reached');

    const cadAssetsRes = await alice.get(`/api/projects/${projectId}/cad-assets`);
    assert.equal(cadAssetsRes.status, 200);
    assert.deepEqual(
      cadAssetsRes.body.cadAssets,
      [],
      'failed mesh-ai version creation must clean up (or avoid inserting) orphaned cad_assets rows',
    );
  });

  it('BUG probe: remote meshy/tripo provider must not be allowed to pivot presigned downloadUrl to loopback when ALLOW_LOCAL_AI_URLS=true', async () => {
    const fetchedUrls: string[] = [];
    const stubFetch: typeof fetch = (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'pivot-task' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/pivot-task') {
        return Promise.resolve(
          jsonResponse(
            {
              status: 'SUCCEEDED',
              model_urls: { glb: 'http://127.0.0.1:8085/health' },
            },
            200,
          ),
        );
      }
      return Promise.resolve(new Response(Uint8Array.from(buildMinimalGlb()), { status: 200 }));
    };

    await withEnv({ ALLOW_LOCAL_AI_URLS: 'true' }, async () => {
      const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
      const alice = await signUp(app, 'bug_remote_to_local_ssrf');
      const projectId = await createProject(alice, 'Remote to Loopback Pivot');

      await alice.put('/api/settings/mesh-ai').send({
        provider: 'meshy',
        baseUrl: 'https://api.meshy.ai',
        apiKey: 'msy_pivot_check_1234',
      });

      const res = await alice
        .post(`/api/projects/${projectId}/mesh-ai`)
        .send({ prompt: 'pivot probe' });
      assert.equal(
        res.status,
        400,
        'remote HTTPS provider must never pivot model download URL to local loopback even when ALLOW_LOCAL_AI_URLS=true',
      );
      assert.equal(
        fetchedUrls.includes('http://127.0.0.1:8085/health'),
        false,
        'must never fetch loopback URL instructed by a remote provider',
      );
    });
  });

  it('BUG probe: remote meshy/tripo download returning non-GLB payload (e.g. HTML/JSON soft-404) must fail with 502 instead of returning corrupt glbBase64', async () => {
    const stubFetch: typeof fetch = (input) => {
      const url = String(input);
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d') {
        return Promise.resolve(jsonResponse({ result: 'bad-glb-task' }, 202));
      }
      if (url === 'https://api.meshy.ai/openapi/v2/text-to-3d/bad-glb-task') {
        return Promise.resolve(
          jsonResponse(
            {
              status: 'SUCCEEDED',
              model_urls: { glb: 'https://assets.meshy.ai/models/soft404.glb' },
            },
            200,
          ),
        );
      }
      if (url === 'https://assets.meshy.ai/models/soft404.glb') {
        return Promise.resolve(
          new Response('<html><body>Error: expired asset</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: 'unexpected' }, 404));
    };

    const app = createChallengeApp(pool, { meshAiFetch: stubFetch });
    const alice = await signUp(app, 'bug_non_glb_payload');
    const projectId = await createProject(alice, 'Non-GLB Payload Probe');

    await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: 'msy_bad_glb_check_1234',
    });

    const res = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'corrupt glb test' });
    assert.equal(
      res.status,
      502,
      'non-GLB response bytes (missing glTF v2 magic header) must be rejected with 502 UpstreamError',
    );
  });

  it('BUG probe: missing Meshy/Tripo API key 400 response must trigger shouldShowAiSettingsLink so OrganicMeshPanel renders Open AI Settings', async () => {
    const app = createChallengeApp(pool, { meshAiFetch: globalThis.fetch });
    const alice = await signUp(app, 'bug_settings_link');
    const projectId = await createProject(alice, 'Missing Key Link Probe');

    // Save Meshy provider without an API key (or after Remove Key)
    const saveRes = await alice.put('/api/settings/mesh-ai').send({
      provider: 'meshy',
      baseUrl: 'https://api.meshy.ai',
      apiKey: '',
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.settings.hasKey, false);

    const genRes = await alice
      .post(`/api/projects/${projectId}/mesh-ai`)
      .send({ prompt: 'figurine without key' });
    assert.equal(genRes.status, 400);

    const clientError = new ApiError(genRes.status, String(genRes.body.error));
    assert.equal(
      shouldShowAiSettingsLink(clientError),
      true,
      `OrganicMeshPanel relies on shouldShowAiSettingsLink(), which returned false for 400 error: "${clientError.message}"`,
    );
  });
});
