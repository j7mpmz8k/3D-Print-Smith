import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, createTestAppWithAi, resetDatabase, setupTestDatabase } from './testDatabase';
import { CryptoService } from '../services/cryptoService';

const VALID_PASSWORD = 'settings-1';
// Must match the key wired into testDatabase.ts so the stored ciphertext can be
// decrypted again from these black-box tests.
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_AI_TIMEOUT_MS = 180000;
const HANG_TIMEOUT_MS = 40;
const API_KEY = 'sk-live-1234';
const ROTATED_KEY = 'sk-rotated-9876';

// Response shape from ARCHITECTURE.md section 10.
interface AiSettingsSummary {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

interface AiTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
}

interface StoredKeyRow {
  api_key_ciphertext: string | null;
  api_key_iv: string | null;
  api_key_tag: string | null;
  api_key_last4: string | null;
}

// One outgoing LLM HTTP call as captured by the injected fetch stub.
interface RecordedAiRequest {
  endpoint: string;
  authorization: string | null;
  payload: unknown;
}

function settingsOf(response: request.Response): AiSettingsSummary {
  return response.body.settings as AiSettingsSummary;
}

function assertErrorJson(response: request.Response, expectedStatus: number): void {
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok(response.body.error.length > 0);
}

async function signUp(app: Express, username: string): Promise<request.Agent> {
  const agent = request.agent(app);
  const response = await agent
    .post('/api/auth/signup')
    .send({ username, password: VALID_PASSWORD });
  assert.equal(response.status, 201);
  return agent;
}

// Fetch stub for POST /api/settings/ai/test: records the outgoing request and
// replies like an OpenAI-compatible provider.
function stubChatReply(replyText: string, recorded: RecordedAiRequest[]): typeof fetch {
  const fetchFn: typeof fetch = (input, init) => {
    const headers = new Headers(init === undefined ? undefined : init.headers);
    let rawBody = '';
    if (init !== undefined && typeof init.body === 'string') {
      rawBody = init.body;
    }
    recorded.push({
      endpoint: String(input),
      authorization: headers.get('Authorization'),
      payload: JSON.parse(rawBody) as unknown,
    });
    const body = JSON.stringify({
      choices: [{ message: { role: 'assistant', content: replyText } }],
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  };
  return fetchFn;
}

// Fetch stub that replies with a provider-side HTTP error carrying secret
// material in the message, to prove redaction before anything reaches clients.
function stubChatStatusError(status: number, errorPayload: unknown): typeof fetch {
  const fetchFn: typeof fetch = () => {
    const body = JSON.stringify(errorPayload);
    return Promise.resolve(
      new Response(body, { status, headers: { 'Content-Type': 'application/json' } }),
    );
  };
  return fetchFn;
}

// Fetch stub that rejects only once the request signal aborts, so the real
// AbortSignal.timeout wiring inside AiService produces the timeout.
function stubChatHang(): typeof fetch {
  const fetchFn: typeof fetch = (_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      let signal: AbortSignal | null = null;
      if (init !== undefined && init.signal !== undefined && init.signal !== null) {
        signal = init.signal;
      }
      if (signal === null) {
        reject(new Error('hanging fetch stub requires an abort signal'));
        return;
      }
      signal.addEventListener('abort', () => {
        const timeoutError = new Error('The operation was aborted');
        timeoutError.name = 'TimeoutError';
        reject(timeoutError);
      });
    });
  };
  return fetchFn;
}

// Table and column names are compile-time constants from this file, never input.
async function fetchStoredKeyRow(pool: Pool, username: string): Promise<StoredKeyRow | null> {
  const result = await pool.query<StoredKeyRow>(
    `SELECT s.api_key_ciphertext, s.api_key_iv, s.api_key_tag, s.api_key_last4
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

describe('AI settings API', () => {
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

  it('requires authentication for every settings endpoint', async () => {
    assertErrorJson(await request(app).get('/api/settings/ai'), 401);
    assertErrorJson(
      await request(app)
        .put('/api/settings/ai')
        .send({ baseUrl: 'https://api.example.com', model: 'm', apiKey: '' }),
      401,
    );
    assertErrorJson(await request(app).delete('/api/settings/ai/key'), 401);
    assertErrorJson(await request(app).post('/api/settings/ai/test'), 401);
  });

  it('returns settings: null while nothing is configured', async () => {
    const alice = await signUp(app, 'alice');
    const response = await alice.get('/api/settings/ai');
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ['settings']);
    assert.deepEqual(response.body, { settings: null });
  });

  it('stores trimmed settings with an encrypted key and never echoes secret material', async () => {
    const alice = await signUp(app, 'alice');
    const putResponse = await alice.put('/api/settings/ai').send({
      baseUrl: ' https://api.example.com/v1/ ',
      model: ' gemini-2.5-flash ',
      apiKey: ` ${API_KEY} `,
    });
    assert.equal(putResponse.status, 200);
    assert.deepEqual(Object.keys(putResponse.body), ['settings']);

    const stored = settingsOf(putResponse);
    assert.deepEqual(Object.keys(stored).sort(), [
      'baseUrl',
      'hasKey',
      'keyLast4',
      'model',
      'updatedAt',
    ]);
    assert.equal(stored.baseUrl, 'https://api.example.com/v1', 'baseUrl must trim and lose its trailing slash');
    assert.equal(stored.model, 'gemini-2.5-flash');
    assert.equal(stored.hasKey, true);
    assert.equal(stored.keyLast4, '1234');
    assert.ok(!Number.isNaN(Date.parse(stored.updatedAt)), 'updatedAt must be a timestamp');

    const getResponse = await alice.get('/api/settings/ai');
    assert.equal(getResponse.status, 200);
    assert.deepEqual(settingsOf(getResponse), stored);

    const row = await fetchStoredKeyRow(pool, 'alice');
    assert.ok(row !== null, 'a user_ai_settings row must exist');
    assert.ok(row.api_key_ciphertext !== null);
    assert.ok(row.api_key_iv !== null);
    assert.ok(row.api_key_tag !== null);
    assert.notEqual(row.api_key_ciphertext, API_KEY, 'the key must never be stored in plaintext');
    const cryptoService = new CryptoService(TEST_ENCRYPTION_KEY);
    assert.equal(
      cryptoService.decrypt({
        ciphertext: row.api_key_ciphertext,
        iv: row.api_key_iv as string,
        tag: row.api_key_tag as string,
      }),
      API_KEY,
      'the stored ciphertext must decrypt back to the submitted key',
    );

    const echoed = JSON.stringify(putResponse.body) + JSON.stringify(getResponse.body);
    assert.ok(!echoed.includes(API_KEY), 'no response may echo the plaintext key');
    assert.ok(!echoed.includes(row.api_key_ciphertext), 'no response may echo the ciphertext');
    assert.ok(!echoed.includes(row.api_key_iv as string), 'no response may echo the IV');
    assert.ok(!echoed.includes(row.api_key_tag as string), 'no response may echo the auth tag');
  });

  it('keeps the stored key on same-origin blank apiKey PUTs, rejects cross-origin blank swaps, and rotates on a new key', async () => {
    const alice = await signUp(app, 'alice');
    const initial = await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://api.example.com/v1', model: 'first-model', apiKey: API_KEY });
    assert.equal(initial.status, 200);
    const firstRow = await fetchStoredKeyRow(pool, 'alice');
    assert.ok(firstRow !== null && firstRow.api_key_ciphertext !== null);

    const blankKey = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://api.example.com/v2',
      model: 'second-model',
      apiKey: '   ',
    });
    assert.equal(blankKey.status, 200);
    const blankSettings = settingsOf(blankKey);
    assert.equal(blankSettings.baseUrl, 'https://api.example.com/v2');
    assert.equal(blankSettings.model, 'second-model');
    assert.equal(blankSettings.hasKey, true, 'a same-origin blank apiKey must preserve the stored key');
    assert.equal(blankSettings.keyLast4, '1234');

    const blankRow = await fetchStoredKeyRow(pool, 'alice');
    assert.ok(blankRow !== null);
    assert.equal(blankRow.api_key_ciphertext, firstRow.api_key_ciphertext);
    assert.equal(blankRow.api_key_iv, firstRow.api_key_iv);
    assert.equal(blankRow.api_key_tag, firstRow.api_key_tag);
    assert.equal(blankRow.api_key_last4, '1234');

    const crossOriginBlank = await alice.put('/api/settings/ai').send({
      baseUrl: 'https://other.example.com/v1',
      model: 'second-model',
      apiKey: '',
    });
    assertErrorJson(crossOriginBlank, 400);

    const rotated = await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://other.example.com/v1', model: 'second-model', apiKey: ROTATED_KEY });
    assert.equal(rotated.status, 200);
    assert.equal(settingsOf(rotated).hasKey, true);
    assert.equal(settingsOf(rotated).keyLast4, '9876');

    const rotatedRow = await fetchStoredKeyRow(pool, 'alice');
    assert.ok(rotatedRow !== null && rotatedRow.api_key_ciphertext !== null);
    assert.notEqual(rotatedRow.api_key_ciphertext, firstRow.api_key_ciphertext);
    assert.equal(rotatedRow.api_key_last4, '9876');
    const cryptoService = new CryptoService(TEST_ENCRYPTION_KEY);
    assert.equal(
      cryptoService.decrypt({
        ciphertext: rotatedRow.api_key_ciphertext,
        iv: rotatedRow.api_key_iv as string,
        tag: rotatedRow.api_key_tag as string,
      }),
      ROTATED_KEY,
    );
  });

  it('supports local providers that store no API key at all', async () => {
    const bob = await signUp(app, 'bob');
    const response = await bob.put('/api/settings/ai').send({
      baseUrl: 'http://localhost:11434/',
      model: 'strata-local',
      apiKey: '',
    });
    assert.equal(response.status, 200);
    const settings = settingsOf(response);
    assert.equal(settings.baseUrl, 'http://localhost:11434');
    assert.equal(settings.model, 'strata-local');
    assert.equal(settings.hasKey, false, 'a first PUT without a key must store none');
    assert.equal(settings.keyLast4, null);

    const row = await fetchStoredKeyRow(pool, 'bob');
    assert.ok(row !== null);
    assert.equal(row.api_key_ciphertext, null);
    assert.equal(row.api_key_iv, null);
    assert.equal(row.api_key_tag, null);
    assert.equal(row.api_key_last4, null);
  });

  it('tests the connection and sends Authorization only when a key is stored', async () => {
    const keyedRecorded: RecordedAiRequest[] = [];
    const keyedApp = createTestAppWithAi(pool, stubChatReply('OK', keyedRecorded), TEST_AI_TIMEOUT_MS);

    const alice = await signUp(keyedApp, 'alice');
    const configured = await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://api.example.com/v1', model: 'gemini-2.5-flash', apiKey: API_KEY });
    assert.equal(configured.status, 200);

    const testResponse = await alice.post('/api/settings/ai/test');
    assert.equal(testResponse.status, 200);
    assert.deepEqual(Object.keys(testResponse.body), ['result']);
    const result = testResponse.body.result as AiTestResult;
    assert.deepEqual(Object.keys(result).sort(), ['latencyMs', 'model', 'ok']);
    assert.equal(result.ok, true);
    assert.equal(result.model, 'gemini-2.5-flash');
    assert.equal(typeof result.latencyMs, 'number');
    assert.ok(result.latencyMs >= 0);

    assert.equal(keyedRecorded.length, 1, 'the test connection must hit the LLM exactly once');
    assert.equal(keyedRecorded[0].endpoint, 'https://api.example.com/v1/chat/completions');
    assert.equal(keyedRecorded[0].authorization, `Bearer ${API_KEY}`);
    const payload = keyedRecorded[0].payload as { model: string; max_tokens: number };
    assert.equal(payload.model, 'gemini-2.5-flash');
    assert.equal(payload.max_tokens, 16);
  });

  it('omits the Authorization header for keyless local providers', async () => {
    const recorded: RecordedAiRequest[] = [];
    const localApp = createTestAppWithAi(pool, stubChatReply('OK', recorded), TEST_AI_TIMEOUT_MS);

    const bob = await signUp(localApp, 'bob');
    const configured = await bob
      .put('/api/settings/ai')
      .send({ baseUrl: 'http://localhost:11434', model: 'strata-local', apiKey: '' });
    assert.equal(configured.status, 200);

    const testResponse = await bob.post('/api/settings/ai/test');
    assert.equal(testResponse.status, 200);
    assert.equal(testResponse.body.result.ok, true);

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].endpoint, 'http://localhost:11434/chat/completions');
    assert.equal(
      recorded[0].authorization,
      null,
      'keyless settings must not send an Authorization header',
    );
  });

  it('rejects the test connection with 400 while settings are unconfigured', async () => {
    const recorded: RecordedAiRequest[] = [];
    const untouchedApp = createTestAppWithAi(
      pool,
      stubChatReply('OK', recorded),
      TEST_AI_TIMEOUT_MS,
    );
    const carol = await signUp(untouchedApp, 'carol');

    assertErrorJson(await carol.post('/api/settings/ai/test'), 400);
    const response = await carol.post('/api/settings/ai/test');
    assert.ok(
      (response.body.error as string).includes('settings'),
      'the error must tell the user to configure AI settings',
    );
    assert.equal(recorded.length, 0, 'an unconfigured test must never reach the provider');
  });

  it('rejects invalid baseUrl, model and control characters with 400', async () => {
    const alice = await signUp(app, 'alice');
    const invalidPayloads = [
      { baseUrl: 'not-a-url', model: 'model', apiKey: API_KEY },
      { baseUrl: 'ftp://files.example.com', model: 'model', apiKey: API_KEY },
      { baseUrl: '   ', model: 'model', apiKey: API_KEY },
      { baseUrl: 'https://api.example.com/\u0000path', model: 'model', apiKey: API_KEY },
      { baseUrl: 'https://api.example.com', model: '', apiKey: API_KEY },
      { baseUrl: 'https://api.example.com', model: '   ', apiKey: API_KEY },
      { baseUrl: 'https://api.example.com', model: 'mod\u0000el', apiKey: API_KEY },
      { baseUrl: 'https://api.example.com', model: 'model', apiKey: 'ke\u0000y' },
    ];

    for (const payload of invalidPayloads) {
      assertErrorJson(await alice.put('/api/settings/ai').send(payload), 400);
    }

    const response = await alice.get('/api/settings/ai');
    assert.deepEqual(
      response.body,
      { settings: null },
      'rejected PUTs must not create a settings row',
    );
  });

  it('clears the key on DELETE while keeping baseUrl and model', async () => {
    const alice = await signUp(app, 'alice');
    await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://api.example.com/v1', model: 'gemini-2.5-flash', apiKey: API_KEY });

    const deleted = await alice.delete('/api/settings/ai/key');
    assert.equal(deleted.status, 200);
    const settings = settingsOf(deleted);
    assert.equal(settings.baseUrl, 'https://api.example.com/v1');
    assert.equal(settings.model, 'gemini-2.5-flash');
    assert.equal(settings.hasKey, false);
    assert.equal(settings.keyLast4, null);

    const row = await fetchStoredKeyRow(pool, 'alice');
    assert.ok(row !== null, 'the settings row itself must survive');
    assert.equal(row.api_key_ciphertext, null);
    assert.equal(row.api_key_iv, null);
    assert.equal(row.api_key_tag, null);
    assert.equal(row.api_key_last4, null);

    const reread = await alice.get('/api/settings/ai');
    assert.equal(settingsOf(reread).hasKey, false);

    const repeated = await alice.delete('/api/settings/ai/key');
    assert.equal(repeated.status, 200);
    assert.equal(settingsOf(repeated).baseUrl, 'https://api.example.com/v1');
  });

  it('returns settings: null when an unconfigured user clears the key', async () => {
    const bob = await signUp(app, 'bob');
    const response = await bob.delete('/api/settings/ai/key');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { settings: null });
  });

  it('redacts the API key when the provider rejects the test connection', async () => {
    const failingApp = createTestAppWithAi(
      pool,
      stubChatStatusError(401, { error: { message: `Invalid API key ${API_KEY} supplied` } }),
      TEST_AI_TIMEOUT_MS,
    );
    const alice = await signUp(failingApp, 'alice');
    await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://api.example.com/v1', model: 'gemini-2.5-flash', apiKey: API_KEY });

    const response = await alice.post('/api/settings/ai/test');
    assert.equal(response.status, 502);
    assert.deepEqual(Object.keys(response.body), ['error']);
    const message = response.body.error as string;
    assert.ok(!message.includes(API_KEY), 'the upstream failure must not echo the API key');
    assert.ok(message.includes('[REDACTED]'), 'the failure message must carry a redaction marker');
  });

  it('maps provider timeouts to 504', async () => {
    const timingOutApp = createTestAppWithAi(pool, stubChatHang(), HANG_TIMEOUT_MS);
    const alice = await signUp(timingOutApp, 'alice');
    await alice
      .put('/api/settings/ai')
      .send({ baseUrl: 'https://api.example.com/v1', model: 'gemini-2.5-flash', apiKey: API_KEY });

    const response = await alice.post('/api/settings/ai/test');
    assert.equal(response.status, 504);
    assert.deepEqual(Object.keys(response.body), ['error']);
    assert.match(response.body.error as string, /timed out/i);
  });
});
