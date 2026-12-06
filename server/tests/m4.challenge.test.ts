import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { CryptoService } from '../services/cryptoService';
import {
  createTestApp,
  createTestAppWithAi,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'challenge-password-4';
const HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_AI_TIMEOUT_MS = 180000;
const BASE_URL = 'https://llm.example.com/v1';
const MODEL = 'gemini-2.5-flash';
const STANDARD_KEY = 'sk-live-standard-secret-9999';

interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
}

interface AiSettingsSummary {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

interface VersionImageLink {
  imageId: number;
  role: string;
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  scadCode: string;
  images: VersionImageLink[];
}

interface ProjectDetail {
  projectId: number;
  latestVersion: VersionDetail;
}

interface UploadedImage {
  imageId: number;
}

interface StoredSettingsRow {
  base_url: string;
  model: string;
  api_key_ciphertext: string | null;
  api_key_iv: string | null;
  api_key_tag: string | null;
  api_key_last4: string | null;
}

interface AiRequestRow {
  status: string;
  version_id: number | null;
  prompt: string;
  model: string;
  raw_response: string | null;
  error_message: string | null;
  duration_ms: number | null;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => {};
  let rejectFn: (reason: Error) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
  };
}

function assertErrorJson(response: request.Response, expectedStatus: number): void {
  assert.equal(
    response.status,
    expectedStatus,
    `expected HTTP ${expectedStatus}, got ${response.status}: ${response.text}`,
  );
  const contentType = response.headers['content-type'];
  assert.equal(typeof contentType, 'string');
  assert.match(contentType, /^application\/json/);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok(response.body.error.length > 0);
  assert.equal(response.text.includes('    at '), false, 'must not leak stack trace');
  assert.equal(response.text.includes('SELECT '), false, 'must not leak SQL');
  assert.equal(response.text.includes('INSERT '), false, 'must not leak SQL');
}

async function signUp(app: Express, username: string): Promise<request.Agent> {
  const agent = request.agent(app);
  const response = await agent
    .post('/api/auth/signup')
    .send({ username, password: VALID_PASSWORD });
  assert.equal(response.status, 201);
  return agent;
}

async function createProject(agent: request.Agent, title: string): Promise<ProjectDetail> {
  const response = await agent.post('/api/projects').send({ title });
  assert.equal(response.status, 201);
  return response.body.project as ProjectDetail;
}

async function configureAi(
  agent: request.Agent,
  baseUrl: string,
  model: string,
  apiKey: string,
): Promise<void> {
  const response = await agent.put('/api/settings/ai').send({ baseUrl, model, apiKey });
  assert.equal(response.status, 200);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  return Buffer.concat([signature, pngChunk('IHDR', header), pngChunk('IEND', Buffer.alloc(0))]);
}

async function uploadPngImage(
  agent: request.Agent,
  projectId: number,
  filename: string,
  pngBytes: Buffer,
): Promise<number> {
  const response = await agent
    .post(`/api/projects/${projectId}/images`)
    .attach('file', pngBytes, { filename, contentType: 'image/png' });
  assert.equal(response.status, 201);
  const uploaded = response.body.image as UploadedImage;
  return uploaded.imageId;
}

function stubRawResponse(status: number, rawBody: string, contentType: string): typeof fetch {
  const fetchFn: typeof fetch = () => {
    return Promise.resolve(
      new Response(rawBody, { status, headers: { 'Content-Type': contentType } }),
    );
  };
  return fetchFn;
}

function stubAssistantContent(content: unknown): typeof fetch {
  const fetchFn: typeof fetch = () => {
    const body = JSON.stringify({
      choices: [{ message: { role: 'assistant', content } }],
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  };
  return fetchFn;
}

async function fetchStoredSettings(pool: Pool, username: string): Promise<StoredSettingsRow | null> {
  const result = await pool.query<StoredSettingsRow>(
    `SELECT s.base_url, s.model, s.api_key_ciphertext, s.api_key_iv, s.api_key_tag, s.api_key_last4
     FROM user_ai_settings s
     JOIN users u ON u.user_id = s.user_id
     WHERE u.username = $1`,
    [username],
  );
  if (result.rows.length === 0) {
    return null;
  }
  return result.rows[0];
}

async function fetchAiRequests(pool: Pool, projectId: number): Promise<AiRequestRow[]> {
  const result = await pool.query<AiRequestRow>(
    `SELECT status, version_id, prompt, model, raw_response, error_message, duration_ms
     FROM ai_requests WHERE project_id = $1 ORDER BY ai_request_id`,
    [projectId],
  );
  return result.rows;
}

async function countTableRows(pool: Pool, sql: string, params: number[]): Promise<number> {
  const result = await pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0].count);
}

describe('Milestone 4 adversarial challenge', () => {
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

  describe('1. Crypto & API key secrecy invariants', () => {
    it('round-trips empty plaintext and rejects tampered auth tags on empty ciphertexts', () => {
      const cryptoService = new CryptoService(HEX_KEY);
      const emptySecret = cryptoService.encrypt('');
      assert.equal(emptySecret.ciphertext, '');
      assert.equal(cryptoService.decrypt(emptySecret), '');

      const flippedTagChar = emptySecret.tag.startsWith('A') ? 'B' : 'A';
      const tamperedEmpty: EncryptedSecret = {
        ciphertext: '',
        iv: emptySecret.iv,
        tag: flippedTagChar + emptySecret.tag.slice(1),
      };
      assert.throws(() => cryptoService.decrypt(tamperedEmpty), Error);
    });

    it('BUG probe: CryptoService.decrypt rejects non-base64 garbage characters injected into iv, tag, or ciphertext', () => {
      const cryptoService = new CryptoService(HEX_KEY);
      const valid = cryptoService.encrypt('sk-canonical-base64-check');

      const pollutedCiphertext: EncryptedSecret = {
        ciphertext: `$$$${valid.ciphertext}@@@`,
        iv: valid.iv,
        tag: valid.tag,
      };
      assert.throws(
        () => cryptoService.decrypt(pollutedCiphertext),
        Error,
        'ciphertext containing non-base64 characters must be rejected',
      );

      const pollutedIv: EncryptedSecret = {
        ciphertext: valid.ciphertext,
        iv: `!!!${valid.iv}###`,
        tag: valid.tag,
      };
      assert.throws(
        () => cryptoService.decrypt(pollutedIv),
        Error,
        'iv containing non-base64 characters must be rejected',
      );

      const pollutedTag: EncryptedSecret = {
        ciphertext: valid.ciphertext,
        iv: valid.iv,
        tag: `***${valid.tag}%%%`,
      };
      assert.throws(
        () => cryptoService.decrypt(pollutedTag),
        Error,
        'tag containing non-base64 characters must be rejected',
      );
    });

    it('BUG probe: short API keys never expose the full plaintext key in keyLast4 or user_ai_settings.api_key_last4', async () => {
      const alice = await signUp(app, 'alice');
      const shortSecrets = ['abcd', 'xy9', 'k'];

      for (const secret of shortSecrets) {
        const response = await alice.put('/api/settings/ai').send({
          baseUrl: BASE_URL,
          model: MODEL,
          apiKey: secret,
        });
        assert.ok(
          response.status === 400 || response.status === 200,
          `unexpected status ${response.status}`,
        );
        if (response.status === 200) {
          const settings = response.body.settings as AiSettingsSummary;
          assert.notEqual(
            settings.keyLast4,
            secret,
            `PUT /api/settings/ai leaked full plaintext secret "${secret}" via keyLast4`,
          );
          const stored = await fetchStoredSettings(pool, 'alice');
          assert.ok(stored !== null);
          assert.notEqual(
            stored.api_key_last4,
            secret,
            `user_ai_settings.api_key_last4 stored full plaintext secret "${secret}"`,
          );
        }
      }
    });

    it('redacts regex-metacharacter API keys across multiple occurrences in upstream errors and thrown network errors', async () => {
      const regexKey = 'sk-a+b*c?d.[e](f){g}^$|\\end9';

      const upstreamBody = `Auth failed for ${regexKey}; retry with ${regexKey} rejected`;
      const htmlErrorApp = createTestAppWithAi(
        pool,
        stubRawResponse(503, upstreamBody, 'text/plain'),
        TEST_AI_TIMEOUT_MS,
      );
      const alice = await signUp(htmlErrorApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, regexKey);
      const project = await createProject(alice, 'Regex Redaction');

      const upstreamRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make a stand' });
      assertErrorJson(upstreamRes, 502);
      assert.equal((upstreamRes.body.error as string).includes(regexKey), false);
      assert.equal((upstreamRes.body.error as string).includes('[REDACTED]'), true);

      const throwFetch: typeof fetch = () => {
        return Promise.reject(new Error(`Proxy rejected ${regexKey} (${regexKey})`));
      };
      const networkErrorApp = createTestAppWithAi(pool, throwFetch, TEST_AI_TIMEOUT_MS);
      const bob = await signUp(networkErrorApp, 'bob');
      await configureAi(bob, BASE_URL, MODEL, regexKey);
      const bobProject = await createProject(bob, 'Network Throw Redaction');

      const netRes = await bob
        .post(`/api/projects/${bobProject.projectId}/ai`)
        .send({ prompt: 'Make a stand' });
      assertErrorJson(netRes, 502);
      assert.equal((netRes.body.error as string).includes(regexKey), false);
      assert.equal((netRes.body.error as string).includes('[REDACTED]'), true);

      const logs = await fetchAiRequests(pool, bobProject.projectId);
      assert.equal(logs.length, 1);
      assert.equal(JSON.stringify(logs).includes(regexKey), false);
    });

    it('BUG probe: JSON-escaped API keys in Gemini array / string-error / FastAPI upstream bodies are redacted from 502 responses and ai_requests', async () => {
      const slashKey = 'sk-b64/secret+key9999';
      const escapedOnWire = 'sk-b64\\/secret+key9999';

      // Gemini OpenAI-compatible 4xx responses return a top-level JSON array, and
      // serializers that escape "/" as "\/" defeat raw-wire string splitting.
      const geminiErrorWire = `[{"error":{"code":400,"message":"API key not valid: ${escapedOnWire}"}}]`;
      const geminiApp = createTestAppWithAi(
        pool,
        stubRawResponse(400, geminiErrorWire, 'application/json'),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(geminiApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, slashKey);
      const project = await createProject(alice, 'Escaped Key Leak');

      const testConnRes = await alice.post('/api/settings/ai/test');
      assertErrorJson(testConnRes, 502);
      const testErrText = testConnRes.body.error as string;
      assert.equal(testErrText.includes(slashKey), false, 'testConnection leaked unescaped key');
      assert.equal(
        testErrText.includes(escapedOnWire),
        false,
        `testConnection leaked JSON-escaped API key: ${testErrText}`,
      );

      const genRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Build a bracket' });
      assertErrorJson(genRes, 502);
      const genErrText = genRes.body.error as string;
      assert.equal(genErrText.includes(slashKey), false);
      assert.equal(
        genErrText.includes(escapedOnWire),
        false,
        `AI generation response leaked JSON-escaped API key: ${genErrText}`,
      );

      const logs = await fetchAiRequests(pool, project.projectId);
      assert.equal(logs.length, 1);
      const serializedLogs = JSON.stringify(logs);
      assert.equal(serializedLogs.includes(slashKey), false);
      assert.equal(
        serializedLogs.includes(escapedOnWire),
        false,
        'ai_requests.error_message persisted JSON-escaped API key',
      );
    });

    it('BUG probe: ai_requests.raw_response redacts API keys echoed in upstream completion content', async () => {
      const echoedReply = `Authenticated as ${STANDARD_KEY}\n\`\`\`openscad\ncube(12);\n\`\`\``;
      const echoApp = createTestAppWithAi(
        pool,
        stubAssistantContent(echoedReply),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(echoApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, STANDARD_KEY);
      const project = await createProject(alice, 'Raw Response Secrecy');

      const response = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Create a 12mm cube' });
      assert.equal(response.status, 201);

      const logs = await fetchAiRequests(pool, project.projectId);
      assert.equal(logs.length, 1);
      assert.ok(logs[0].raw_response !== null);
      assert.equal(
        logs[0].raw_response.includes(STANDARD_KEY),
        false,
        'ai_requests.raw_response must never persist the plaintext API key',
      );
    });
  });

  describe('2. AI settings validation & HTTP boundary edge cases', () => {
    it('BUG probe: PUT /api/settings/ai rejects baseUrl with userinfo credentials, query strings, fragments, or internal spaces', async () => {
      const alice = await signUp(app, 'alice');
      const invalidBaseUrls = [
        'https://admin:supersecret@api.example.com/v1',
        'http://user@localhost:18080/v1',
        'https://api.example.com/v1?api-version=2025-01-01',
        'https://api.example.com/v1#fragment',
        'https://api.example.com/my path/v1',
      ];

      for (const badUrl of invalidBaseUrls) {
        const res = await alice.put('/api/settings/ai').send({
          baseUrl: badUrl,
          model: MODEL,
          apiKey: STANDARD_KEY,
        });
        assertErrorJson(res, 400);
      }

      const stored = await fetchStoredSettings(pool, 'alice');
      assert.equal(stored, null, 'invalid baseUrl values must never be persisted');
    });

    it('BUG probe: PUT /api/settings/ai rejects apiKey values with non-ASCII / zero-width chars, internal whitespace, or extreme length with 400', async () => {
      const alice = await signUp(app, 'alice');
      const invalidKeys = [
        'sk-zero-width-\u200b-123456',
        'sk-emdash-—-123456',
        'sk-c1-control-\u0080-123456',
        'sk-internal space-123456',
        'k'.repeat(5000),
      ];

      for (const badKey of invalidKeys) {
        const res = await alice.put('/api/settings/ai').send({
          baseUrl: BASE_URL,
          model: MODEL,
          apiKey: badKey,
        });
        assertErrorJson(res, 400);
      }
    });

    it('handles malformed provider payloads, CRLF case-insensitive fences, and OpenAI content-part arrays', async () => {
      const malformedBodies = [
        'not-json-at-all',
        '{}',
        '{"choices":[]}',
        '{"choices":[null]}',
        '{"choices":[{"message":null}]}',
        '{"choices":[{"message":{"content":null}}]}',
        '{"choices":[{"message":{"content":[]}}]}',
        '{"choices":[{"message":{"content":"```openscad\\n   \\n```"}}]}',
        '{"choices":[{"message":{"content":"```openscad\\ncube(10);\\u0000\\n```"}}]}',
        '{"choices":[{"message":{"content":"```openscad\\ncube(10);"}}]}',
      ];

      for (const [index, rawBody] of malformedBodies.entries()) {
        const badApp = createTestAppWithAi(
          pool,
          stubRawResponse(200, rawBody, 'application/json'),
          TEST_AI_TIMEOUT_MS,
        );
        const user = await signUp(badApp, `badbody_${index}`);
        await configureAi(user, `${BASE_URL}///`, MODEL, STANDARD_KEY);
        const project = await createProject(user, `Bad Body ${index}`);

        const res = await user
          .post(`/api/projects/${project.projectId}/ai`)
          .send({ prompt: 'Make a cylinder' });
        assertErrorJson(res, 502);

        const logs = await fetchAiRequests(pool, project.projectId);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].status, 'error');
        assert.equal(logs[0].version_id, null);
      }

      // Valid multi-part content array with CRLF fences and mixed-case ```OpenSCAD
      // preferred over an earlier generic fenced block:
      const multiPartContent = [
        { type: 'text', text: 'Notes:\r\n```\r\nignored_generic();\r\n```\r\n' },
        { type: 'text', text: 'Model:\r\n```OpenSCAD  \r\ncylinder(h = 15, r = 4);\r\n```' },
      ];
      const goodApp = createTestAppWithAi(
        pool,
        stubAssistantContent(multiPartContent),
        TEST_AI_TIMEOUT_MS,
      );
      const carol = await signUp(goodApp, 'carol');
      await configureAi(carol, `${BASE_URL}///`, MODEL, STANDARD_KEY);
      const carolProject = await createProject(carol, 'CRLF Multipart');

      const okRes = await carol
        .post(`/api/projects/${carolProject.projectId}/ai`)
        .send({ prompt: 'Make a 15mm cylinder' });
      assert.equal(okRes.status, 201);
      const created = okRes.body.version as VersionDetail;
      assert.equal(created.scadCode, 'cylinder(h = 15, r = 4);');
    });

    it('BUG probe: fence extractor rejects replies containing only non-code blocks instead of capturing inter-block prose, and accepts ```scad blocks', async () => {
      // Reply with TWO plaintext fenced blocks and English prose in between (zero OpenSCAD code):
      const twoTextBlocks = [
        'I found a problem with your dimensions:',
        '```plaintext',
        'min_t = 5mm > max_t = 3mm',
        '```',
        'Please clarify which thickness you intended:',
        '```plaintext',
        'min_t = 0.8mm, max_t = 3.0mm',
        '```',
      ].join('\n');

      const proseBugApp = createTestAppWithAi(
        pool,
        stubAssistantContent(twoTextBlocks),
        TEST_AI_TIMEOUT_MS,
      );
      const alice = await signUp(proseBugApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, STANDARD_KEY);
      const aliceProject = await createProject(alice, 'Fence Inversion Bug');

      const proseRes = await alice
        .post(`/api/projects/${aliceProject.projectId}/ai`)
        .send({ prompt: 'Fix my plate' });
      if (proseRes.status === 201) {
        const buggyVersion = proseRes.body.version as VersionDetail;
        assert.equal(
          buggyVersion.scadCode.includes('Please clarify'),
          false,
          `extractScadCode captured English prose OUTSIDE the fenced blocks as scadCode: "${buggyVersion.scadCode}"`,
        );
      } else {
        assertErrorJson(proseRes, 502);
      }

      // Single ```scad fenced block (standard OpenSCAD file-extension language tag):
      const scadTagReply = 'Here is the part:\n```scad\nsphere(r = 12);\n```';
      const scadTagApp = createTestAppWithAi(
        pool,
        stubAssistantContent(scadTagReply),
        TEST_AI_TIMEOUT_MS,
      );
      const bob = await signUp(scadTagApp, 'bob');
      await configureAi(bob, BASE_URL, MODEL, STANDARD_KEY);
      const bobProject = await createProject(bob, 'Scad Language Tag');

      const scadTagRes = await bob
        .post(`/api/projects/${bobProject.projectId}/ai`)
        .send({ prompt: 'Make a sphere' });
      assert.equal(
        scadTagRes.status,
        201,
        `expected 201 for \`\`\`scad fenced block, got ${scadTagRes.status}: ${scadTagRes.text}`,
      );
      const bobVersion = scadTagRes.body.version as VersionDetail;
      assert.equal(bobVersion.scadCode, 'sphere(r = 12);');
    });

    it('aborts the upstream LLM fetch and creates no version when the client disconnects mid-generation', async () => {
      const fetchStarted = createDeferred<void>();
      const abortObserved = createDeferred<void>();
      let upstreamSignalAborted = false;

      const abortAwareFetch: typeof fetch = (_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          fetchStarted.resolve();
          const signal = init === undefined ? undefined : init.signal;
          if (!signal) {
            reject(new Error('missing AbortSignal on upstream fetch'));
            return;
          }
          signal.addEventListener('abort', () => {
            upstreamSignalAborted = true;
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            abortObserved.resolve();
          });
        });
      };

      const abortApp = createTestAppWithAi(pool, abortAwareFetch, TEST_AI_TIMEOUT_MS);
      const signupRes = await request(abortApp)
        .post('/api/auth/signup')
        .send({ username: 'disconnect_user', password: VALID_PASSWORD });
      assert.equal(signupRes.status, 201);
      const rawSetCookie = signupRes.headers['set-cookie'];
      const cookieHeader = Array.isArray(rawSetCookie) ? rawSetCookie[0] : String(rawSetCookie);

      const cfgRes = await request(abortApp)
        .put('/api/settings/ai')
        .set('Cookie', cookieHeader)
        .send({ baseUrl: BASE_URL, model: MODEL, apiKey: STANDARD_KEY });
      assert.equal(cfgRes.status, 200);

      const projRes = await request(abortApp)
        .post('/api/projects')
        .set('Cookie', cookieHeader)
        .send({ title: 'Abort Mid-Flight' });
      assert.equal(projRes.status, 201);
      const project = projRes.body.project as ProjectDetail;

      const server = http.createServer(abortApp);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      try {
        const address = server.address() as AddressInfo;
        const payload = JSON.stringify({ prompt: 'Slow generation that user cancels' });
        const clientReq = http.request({
          hostname: '127.0.0.1',
          port: address.port,
          path: `/api/projects/${project.projectId}/ai`,
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        });
        clientReq.on('error', () => {
          // Expected socket reset after clientReq.destroy().
        });
        clientReq.write(payload);
        clientReq.end();

        await fetchStarted.promise;
        clientReq.destroy();
        await abortObserved.promise;

        // Allow AiController's catch block to finish writing the ai_requests row.
        for (const delayMs of [10, 20, 40, 80]) {
          const currentLogs = await fetchAiRequests(pool, project.projectId);
          if (currentLogs.length > 0) {
            break;
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
        }

        assert.equal(upstreamSignalAborted, true, 'upstream fetch signal must abort on disconnect');
        const versionCount = await countTableRows(
          pool,
          'SELECT COUNT(*) AS count FROM versions WHERE project_id = $1',
          [project.projectId],
        );
        assert.equal(versionCount, 1, 'cancelled AI request must not insert a new version');

        const logs = await fetchAiRequests(pool, project.projectId);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].status, 'error');
        assert.equal(logs[0].version_id, null);
        assert.match(logs[0].error_message as string, /cancelled/i);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });
  });

  describe('3. Data integrity, version lineage & concurrency', () => {
    it('handles concurrent settings upserts, dual-role images, standalone image delete protection, and cascading project delete', async () => {
      let generatedScad = 'cube(10);';
      const stubDynamicFetch: typeof fetch = () => {
        const body = JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: `\`\`\`openscad\n${generatedScad}\n\`\`\`` } },
          ],
        });
        return Promise.resolve(
          new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      };
      const workingApp = createTestAppWithAi(pool, stubDynamicFetch, TEST_AI_TIMEOUT_MS);

      const alice = await signUp(workingApp, 'alice');

      // Concurrent settings upserts on a user with no prior user_ai_settings row:
      const [upsertA, upsertB, upsertC] = await Promise.all([
        alice
          .put('/api/settings/ai')
          .send({ baseUrl: BASE_URL, model: 'model-a', apiKey: 'sk-concurrent-aaaa' }),
        alice
          .put('/api/settings/ai')
          .send({ baseUrl: BASE_URL, model: 'model-b', apiKey: 'sk-concurrent-bbbb' }),
        alice.put('/api/settings/ai').send({ baseUrl: BASE_URL, model: 'model-c', apiKey: '' }),
      ]);
      assert.equal(upsertA.status, 200);
      assert.equal(upsertB.status, 200);
      assert.equal(upsertC.status, 200);

      await configureAi(alice, BASE_URL, MODEL, STANDARD_KEY);
      const project = await createProject(alice, 'Cascade & Dual Role');
      const sharedImageId = await uploadPngImage(
        alice,
        project.projectId,
        'heightmap.png',
        buildPng(24, 24),
      );

      generatedScad = `surface(file = "img_${sharedImageId}.png", invert = true);\ncube(24);`;

      // Two concurrent AI generations sharing the same image as BOTH reference and geometry:
      const [gen1, gen2] = await Promise.all([
        alice.post(`/api/projects/${project.projectId}/ai`).send({
          prompt: 'First emboss',
          referenceImageIds: [sharedImageId],
          geometryImageIds: [sharedImageId],
        }),
        alice.post(`/api/projects/${project.projectId}/ai`).send({
          prompt: 'Second emboss',
          referenceImageIds: [sharedImageId],
          geometryImageIds: [sharedImageId],
        }),
      ]);
      assert.equal(gen1.status, 201);
      assert.equal(gen2.status, 201);

      const vA = gen1.body.version as VersionDetail;
      const vB = gen2.body.version as VersionDetail;
      const versionNumbers = [vA.versionNumber, vB.versionNumber].sort((a, b) => a - b);
      assert.deepEqual(versionNumbers, [2, 3], 'FOR UPDATE lock must serialize version_number');
      assert.deepEqual(vA.images, [
        { imageId: sharedImageId, role: 'geometry' },
        { imageId: sharedImageId, role: 'reference' },
      ]);

      // Standalone deletion of an image referenced in version_images must be blocked by NO ACTION FK:
      await assert.rejects(
        () => pool.query('DELETE FROM images WHERE image_id = $1', [sharedImageId]),
        { code: '23503' },
      );

      // Deleting the owning project cascades versions, images, version_images, and ai_requests cleanly:
      const delRes = await alice.delete(`/api/projects/${project.projectId}`);
      assert.equal(delRes.status, 200);
      assert.deepEqual(delRes.body, { ok: true });

      assert.equal(
        await countTableRows(
          pool,
          'SELECT COUNT(*) AS count FROM versions WHERE project_id = $1',
          [project.projectId],
        ),
        0,
      );
      assert.equal(
        await countTableRows(pool, 'SELECT COUNT(*) AS count FROM images WHERE project_id = $1', [
          project.projectId,
        ]),
        0,
      );
      assert.equal(
        await countTableRows(
          pool,
          'SELECT COUNT(*) AS count FROM version_images WHERE image_id = $1',
          [sharedImageId],
        ),
        0,
      );
      assert.equal(
        await countTableRows(
          pool,
          'SELECT COUNT(*) AS count FROM ai_requests WHERE project_id = $1',
          [project.projectId],
        ),
        0,
      );
    });

    it('BUG probe: AI generation records parentVersionId as the version whose scadCode was sent to the LLM when another save lands mid-flight', async () => {
      const llmEntered = createDeferred<void>();
      const releaseLlm = createDeferred<string>();

      const gatedFetch: typeof fetch = async () => {
        llmEntered.resolve();
        const scadReply = await releaseLlm.promise;
        const body = JSON.stringify({
          choices: [{ message: { role: 'assistant', content: scadReply } }],
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const raceApp = createTestAppWithAi(pool, gatedFetch, TEST_AI_TIMEOUT_MS);
      const alice = await signUp(raceApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, STANDARD_KEY);
      const project = await createProject(alice, 'Parent Lineage Race');
      const starterVersionId = project.latestVersion.versionId;

      // Start slow AI generation while starterVersionId (v1) is latest.
      // Eagerly attach .then() because supertest Test objects are lazy Thenables.
      const aiPromise = alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Modify starter cube' })
        .then((res) => res);

      await llmEntered.promise;

      // While the LLM is thinking about v1, a manual save creates v2:
      const manualRes = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'sphere(99);', source: 'manual', prompt: null });
      assert.equal(manualRes.status, 201);
      const manualVersion = manualRes.body.version as VersionDetail;
      assert.equal(manualVersion.versionNumber, 2);
      assert.equal(manualVersion.parentVersionId, starterVersionId);

      // Now let the LLM finish its edit of v1:
      releaseLlm.resolve('```openscad\ncube(25);\n```');
      const aiRes = await aiPromise;
      assert.equal(aiRes.status, 201);
      const aiVersion = aiRes.body.version as VersionDetail;

      assert.equal(aiVersion.versionNumber, 3);
      assert.equal(
        aiVersion.parentVersionId,
        starterVersionId,
        `SPEC §7 requires parent_version_id to be the version the AI change was based on (${starterVersionId}), not the concurrent manual version (${manualVersion.versionId})`,
      );
    });
  });
});
