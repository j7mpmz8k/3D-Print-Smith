import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, createTestAppWithAi, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'generate-1';
const TEST_AI_TIMEOUT_MS = 180000;
const HANG_TIMEOUT_MS = 40;
const BASE_URL = 'https://llm.example.com/v1';
const MODEL = 'printsmith-test-model';
const API_KEY = 'sk-live-secret-abc';

// Response shapes from ARCHITECTURE.md sections 8 and 10.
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
  hasThumbnail: boolean;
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

interface AiRequestRow {
  status: string;
  version_id: number | null;
  prompt: string;
  model: string;
  raw_response: string | null;
  error_message: string | null;
  duration_ms: number | null;
}

// One outgoing LLM HTTP call as captured by the injected fetch stub.
interface RecordedAiRequest {
  endpoint: string;
  authorization: string | null;
  payload: unknown;
}

interface ChatMessage {
  role: string;
  content: unknown;
}

interface ChatPayload {
  model: string;
  messages: ChatMessage[];
}

interface TextPart {
  type: string;
  text: string;
}

interface ImageUrlPart {
  type: string;
  image_url: { url: string };
}

function versionOf(response: request.Response): VersionDetail {
  return response.body.version as VersionDetail;
}

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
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

async function createProject(agent: request.Agent, title: string): Promise<ProjectDetail> {
  const response = await agent.post('/api/projects').send({ title });
  assert.equal(response.status, 201);
  return projectOf(response);
}

async function saveManualVersion(
  agent: request.Agent,
  projectId: number,
  scadCode: string,
): Promise<VersionDetail> {
  const response = await agent
    .post(`/api/projects/${projectId}/versions`)
    .send({ scadCode, source: 'manual', prompt: null });
  assert.equal(response.status, 201);
  return versionOf(response);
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
  const image = response.body.image as UploadedImage;
  return image.imageId;
}

// ---------------------------------------------------------------------------
// Minimal but structurally valid PNG builder (same layout images.test.ts uses).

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
  header[8] = 8; // bit depth
  header[9] = 0; // color type: grayscale
  const chunks: Buffer[] = [signature, pngChunk('IHDR', header)];
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Injected fetch doubles for the external LLM boundary.

function stubChatReply(replyProvider: () => string, recorded: RecordedAiRequest[]): typeof fetch {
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
      choices: [{ message: { role: 'assistant', content: replyProvider() } }],
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  };
  return fetchFn;
}

function stubChatStatusError(status: number, errorPayload: unknown): typeof fetch {
  const fetchFn: typeof fetch = () => {
    const body = JSON.stringify(errorPayload);
    return Promise.resolve(
      new Response(body, { status, headers: { 'Content-Type': 'application/json' } }),
    );
  };
  return fetchFn;
}

// Rejects only once the request signal aborts, so AiService's real
// AbortSignal.timeout wiring produces the gateway timeout.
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
async function countVersions(pool: Pool, projectId: number): Promise<number> {
  const result = await pool.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM versions WHERE project_id = $1',
    [projectId],
  );
  return Number(result.rows[0].count);
}

async function fetchAiRequestRows(pool: Pool, projectId: number): Promise<AiRequestRow[]> {
  const result = await pool.query<AiRequestRow>(
    `SELECT status, version_id, prompt, model, raw_response, error_message, duration_ms
     FROM ai_requests WHERE project_id = $1 ORDER BY ai_request_id`,
    [projectId],
  );
  return result.rows;
}

describe('AI generation API', () => {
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

  it('requires authentication and hides projects from non-owners with 404', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'Private Sketches');
    await saveManualVersion(alice, project.projectId, 'cube(10);');
    const bob = await signUp(app, 'bob');

    assertErrorJson(
      await request(app)
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make a box' }),
      401,
    );

    assertErrorJson(
      await bob
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make a box' }),
      404,
    );

    const published = await alice
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);
    assertErrorJson(
      await bob
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make a box' }),
      404,
    );
  });

  it('rejects invalid prompts and image id lists with 400', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'Validation');
    await saveManualVersion(alice, project.projectId, 'cube(10);');
    const generatePath = `/api/projects/${project.projectId}/ai`;

    assertErrorJson(await alice.post(generatePath).send({}), 400);
    assertErrorJson(await alice.post(generatePath).send({ prompt: '   ' }), 400);
    assertErrorJson(await alice.post(generatePath).send({ prompt: 'a'.repeat(4001) }), 400);
    assertErrorJson(await alice.post(generatePath).send({ prompt: 'fix\u0000this' }), 400);
    assertErrorJson(await alice.post(generatePath).send({ prompt: 12345 }), 400);
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: 'nope' }),
      400,
    );
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: [0] }),
      400,
    );
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: [-2] }),
      400,
    );
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: [1.5] }),
      400,
    );
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: ['777'] }),
      400,
    );
    assertErrorJson(
      await alice.post(generatePath).send({ prompt: 'hello', referenceImageIds: [777, 777] }),
      400,
    );
    assertErrorJson(
      await alice
        .post(generatePath)
        .send({ prompt: 'hello', referenceImageIds: [1, 2, 3, 4, 5, 6, 7] }),
      400,
    );
    assertErrorJson(
      await alice
        .post(generatePath)
        .send({ prompt: 'hello', geometryImageIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }),
      400,
    );

    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 0, 'rejected inputs must never log AI requests');
  });

  it('rejects image ids that belong to another project with 400', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const aliceProject = await createProject(alice, 'Alice Workspace');
    await saveManualVersion(alice, aliceProject.projectId, 'cube(10);');
    const bobProject = await createProject(bob, 'Bob Workspace');
    const bobImageId = await uploadPngImage(
      bob,
      bobProject.projectId,
      'bob.png',
      buildPng(16, 16),
    );
    await configureAi(alice, BASE_URL, MODEL, API_KEY);

    assertErrorJson(
      await alice
        .post(`/api/projects/${aliceProject.projectId}/ai`)
        .send({ prompt: 'Borrow this', referenceImageIds: [bobImageId] }),
      400,
    );
    assertErrorJson(
      await alice
        .post(`/api/projects/${aliceProject.projectId}/ai`)
        .send({ prompt: 'Borrow this', geometryImageIds: [bobImageId] }),
      400,
    );

    const rows = await fetchAiRequestRows(pool, aliceProject.projectId);
    assert.equal(rows.length, 0, 'foreign image ids must never log AI requests');
  });

  it('answers with 400 asking for settings while AI settings are unconfigured', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'Unconfigured');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a box' });
    assertErrorJson(response, 400);
    assert.ok(
      (response.body.error as string).includes('settings'),
      'the error must tell the user to configure AI settings',
    );

    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 0);
  });

  it('generates a text-only version from a fenced openscad reply', async () => {
    const recorded: RecordedAiRequest[] = [];
    const replyText = 'Sure!\n```openscad\ncube(20);\n```\nThat is the whole model.';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, `${BASE_URL}/`, MODEL, API_KEY);
    const project = await createProject(alice, 'Bigger Box');
    const manualVersion = await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: '  Make it bigger  ' });
    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ['version']);

    const version = versionOf(response);
    assert.equal(version.source, 'ai');
    assert.equal(version.prompt, 'Make it bigger', 'the stored prompt must be trimmed');
    assert.equal(version.scadCode, 'cube(20);');
    assert.equal(version.versionNumber, 3, 'starter blank + manual save precede the AI version');
    assert.equal(version.parentVersionId, manualVersion.versionId);
    assert.equal(version.hasThumbnail, false);
    assert.deepEqual(version.images, []);

    assert.equal(recorded.length, 1, 'the LLM must be called exactly once');
    assert.equal(recorded[0].endpoint, `${BASE_URL}/chat/completions`);
    assert.equal(recorded[0].authorization, `Bearer ${API_KEY}`);
    const payload = recorded[0].payload as ChatPayload;
    assert.equal(payload.model, MODEL);
    assert.equal(payload.messages.length, 2);
    assert.equal(payload.messages[0].role, 'system');
    assert.ok(
      (payload.messages[0].content as string).includes('PrintSmith OpenSCAD Assistant'),
      'the system prompt must introduce the PrintSmith assistant',
    );
    assert.equal(payload.messages[1].role, 'user');
    const userText = payload.messages[1].content as string;
    assert.ok(userText.includes('Current OpenSCAD code:'));
    assert.ok(userText.includes('cube(10);'), 'the current scad code must be sent verbatim');
    assert.ok(userText.includes('Available geometry images: none'));
    assert.ok(userText.includes('Make it bigger'), 'the trimmed user prompt must be sent');

    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'success');
    assert.equal(rows[0].version_id, version.versionId);
    assert.equal(rows[0].prompt, 'Make it bigger');
    assert.equal(rows[0].model, MODEL);
    assert.ok(rows[0].raw_response !== null);
    assert.ok((rows[0].raw_response as string).includes('cube(20);'));
    assert.equal(rows[0].error_message, null);
    assert.ok(rows[0].duration_ms !== null && rows[0].duration_ms >= 0);

    const leaked = JSON.stringify(response.body) + JSON.stringify(rows);
    assert.ok(!leaked.includes(API_KEY), 'no success output may contain the API key');
  });

  it('passes multimodal data URLs and geometry hints and links both image roles', async () => {
    const recorded: RecordedAiRequest[] = [];
    const photoBytes = buildPng(64, 48);
    const plateBytes = buildPng(32, 32);
    // The reply is decided after the uploads, because the OpenSCAD code must
    // reference the uploaded plate by its real image id.
    let replyText = 'Working on it.';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Photo Emboss');
    await saveManualVersion(alice, project.projectId, 'cube(10);');
    const photoId = await uploadPngImage(alice, project.projectId, 'photo.png', photoBytes);
    const plateId = await uploadPngImage(alice, project.projectId, 'plate.png', plateBytes);

    replyText =
      '```openscad\ntranslate([0, 0, 1]) surface(file = "img_' +
      plateId +
      '.png", invert = true);\ncube(30);\n```';

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({
        prompt: 'Emboss this photo onto the plate',
        referenceImageIds: [photoId, plateId],
        geometryImageIds: [plateId],
      });
    assert.equal(response.status, 201);

    const version = versionOf(response);
    assert.equal(version.source, 'ai');
    assert.equal(version.prompt, 'Emboss this photo onto the plate');
    assert.ok(version.scadCode.includes(`img_${plateId}.png`));
    assert.deepEqual(version.images, [
      { imageId: plateId, role: 'geometry' },
      { imageId: photoId, role: 'reference' },
      { imageId: plateId, role: 'reference' },
    ], 'one image may serve as both geometry and reference');

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].endpoint, `${BASE_URL}/chat/completions`);
    assert.equal(recorded[0].authorization, `Bearer ${API_KEY}`);
    const payload = recorded[0].payload as ChatPayload;
    assert.equal(payload.model, MODEL);
    const parts = payload.messages[1].content as (TextPart | ImageUrlPart)[];
    assert.equal(parts.length, 3, 'the text part plus two reference images must be sent');

    const textPart = parts[0] as TextPart;
    assert.equal(textPart.type, 'text');
    assert.ok(textPart.text.includes(`- img_${plateId}.png (32x32 px)`));
    assert.ok(textPart.text.includes('Visual reference images attached: 2'));
    assert.ok(textPart.text.includes('Emboss this photo onto the plate'));

    const photoPart = parts[1] as ImageUrlPart;
    assert.equal(photoPart.type, 'image_url');
    assert.equal(photoPart.image_url.url, `data:image/png;base64,${photoBytes.toString('base64')}`);
    const platePart = parts[2] as ImageUrlPart;
    assert.equal(platePart.type, 'image_url');
    assert.equal(platePart.image_url.url, `data:image/png;base64,${plateBytes.toString('base64')}`);

    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'success');
    assert.equal(rows[0].version_id, version.versionId);
  });

  it('falls back to the first generic fenced block when no openscad fence exists', async () => {
    const recorded: RecordedAiRequest[] = [];
    const replyText = 'Here you go:\n```\ndifference() { cube(5); }\n```';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Generic Fence');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Hollow it out' });
    assert.equal(response.status, 201);
    assert.equal(versionOf(response).scadCode, 'difference() { cube(5); }');
    assert.equal(recorded.length, 1);
  });

  it('logs an error and creates no version when the reply has no code block', async () => {
    const recorded: RecordedAiRequest[] = [];
    const replyText = 'Sorry, I cannot help with that request.';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'No Code');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a box' });
    assertErrorJson(response, 502);

    assert.equal(
      await countVersions(pool, project.projectId),
      2,
      'only the starter and manual versions may exist',
    );
    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].version_id, null);
    assert.equal(rows[0].prompt, 'Make a box');
    assert.equal(rows[0].model, MODEL);
    assert.ok(
      (rows[0].error_message as string).includes('did not include an OpenSCAD code block'),
    );
    assert.ok(!JSON.stringify(rows).includes(API_KEY));
  });

  it('rejects hallucinated image filenames with 502 and an error row', async () => {
    const recorded: RecordedAiRequest[] = [];
    const replyText =
      '```openscad\nsurface(file = "img_999999.png", invert = true);\ncube(30);\n```';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Hallucination');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Use my image' });
    assertErrorJson(response, 502);
    assert.ok(
      (response.body.error as string).includes('999999'),
      'the error must name the invented image id',
    );

    assert.equal(
      await countVersions(pool, project.projectId),
      2,
      'only the starter and manual versions may exist',
    );
    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].version_id, null);
    assert.ok((rows[0].error_message as string).includes('Image 999999'));
  });

  it('redacts the API key from upstream failures in responses and logs', async () => {
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatStatusError(401, { error: { message: `Invalid API key ${API_KEY} supplied` } }),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Revoked Key');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a box' });
    assertErrorJson(response, 502);
    const message = response.body.error as string;
    assert.ok(message.includes('status 401'));
    assert.ok(!message.includes(API_KEY), 'the response must not echo the API key');
    assert.ok(message.includes('[REDACTED]'));

    assert.equal(
      await countVersions(pool, project.projectId),
      2,
      'only the starter and manual versions may exist',
    );
    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].version_id, null);
    const loggedError = rows[0].error_message as string;
    assert.ok(!loggedError.includes(API_KEY), 'the log must not store the API key');
    assert.ok(loggedError.includes('[REDACTED]'));
  });

  it('maps upstream timeouts to 504 with an error row', async () => {
    const stubbedApp = createTestAppWithAi(pool, stubChatHang(), HANG_TIMEOUT_MS);

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Slow Provider');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a box' });
    assertErrorJson(response, 504);
    assert.match(response.body.error as string, /timed out/i);

    assert.equal(
      await countVersions(pool, project.projectId),
      2,
      'only the starter and manual versions may exist',
    );
    const rows = await fetchAiRequestRows(pool, project.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'error');
    assert.equal(rows[0].version_id, null);
    assert.match(rows[0].error_message as string, /timed out/i);
    assert.ok(!JSON.stringify(rows).includes(API_KEY));
  });

  it('sends max_tokens and reasoning_effort and retries without reasoning_effort on 400 rejection', async () => {
    const payloads: Record<string, unknown>[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const bodyText = init !== undefined && typeof init.body === 'string' ? init.body : '';
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      payloads.push(parsed);
      if ('reasoning_effort' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '```openscad\nsphere(r = 8);\n```' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const stubbedApp = createTestAppWithAi(pool, fetchStub, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Strict Provider');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a sphere' });
    assert.equal(response.status, 201);
    assert.equal(versionOf(response).scadCode, 'sphere(r = 8);');
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0].max_tokens, 16384);
    assert.equal(payloads[0].reasoning_effort, 'low');
    assert.equal(payloads[0].stream, true);
    assert.deepEqual(payloads[0].stream_options, { include_usage: true });
    assert.equal(payloads[1].max_tokens, 16384);
    assert.equal('reasoning_effort' in payloads[1], false);
    assert.equal(payloads[1].stream, true);
  });

  it('reports a clear truncation message when finish_reason is length before closing the fence', async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'length',
              message: { role: 'assistant', content: '```openscad\ncube([10, 20, 30]);' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const stubbedApp = createTestAppWithAi(pool, fetchStub, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Truncated Reply');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Make a complex bear' });
    assertErrorJson(response, 502);
    assert.match(response.body.error as string, /cut off before finishing/i);
  });

  it('auto-merges latest version geometry images when omitted and includes the hull guardrail', async () => {
    const recorded: RecordedAiRequest[] = [];
    const heightmapBytes = buildPng(40, 24);
    const referenceBytes = buildPng(16, 16);
    let replyText = '';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'Lithophane Fix');
    const heightmapId = await uploadPngImage(
      alice,
      project.projectId,
      'heightmap.png',
      heightmapBytes,
    );
    const refOnlyId = await uploadPngImage(
      alice,
      project.projectId,
      'ref-only.png',
      referenceBytes,
    );

    // Save a latest version that uses heightmapId as a geometry image and
    // refOnlyId strictly as a reference image.
    const lithophaneCode =
      'union() {\n  cube([60, 40, 1]);\n  translate([0, 0, 1]) surface(file = "img_' +
      heightmapId +
      '.png", invert = true);\n}';
    const seedVersionRes = await alice
      .post(`/api/projects/${project.projectId}/versions`)
      .send({
        scadCode: lithophaneCode,
        source: 'lithophane',
        prompt: 'Initial lithophane',
        referenceImageIds: [refOnlyId],
      });
    assert.equal(seedVersionRes.status, 201);

    replyText = '```openscad\n' + lithophaneCode + '\n```';

    // Omit geometryImageIds completely (matching Fix with AI requests).
    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Fix non-manifold edges on this lithophane' });
    assert.equal(response.status, 201);
    assert.equal(recorded.length, 1);

    const payload = recorded[0].payload as ChatPayload;
    const systemText = payload.messages[0].content as string;
    assert.ok(
      systemText.includes('hull()') && systemText.includes('minkowski()'),
      'the system prompt must forbid hull()/minkowski() shortcuts on imported/concave models',
    );

    const userText = payload.messages[1].content as string;
    assert.ok(
      userText.includes(`- img_${heightmapId}.png (40x24 px)`),
      'latest version geometry image must be auto-merged when geometryImageIds is omitted',
    );
    assert.ok(
      !userText.includes(`- img_${refOnlyId}.png`),
      'reference-only images on the latest version must not be merged as geometry images',
    );
  });

  it('streams SSE completions end-to-end and persists generated code and token usage', async () => {
    const encoder = new TextEncoder();
    const sseBody = [
      ': keep-alive\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"Thinking about cylinder dimensions."}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"```openscad\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"cylinder(h = 25, r = 10);\\n```"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const fetchStub: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseBody));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    };

    const stubbedApp = createTestAppWithAi(pool, fetchStub, TEST_AI_TIMEOUT_MS);
    const alice = await signUp(stubbedApp, 'alice');
    await configureAi(alice, BASE_URL, MODEL, API_KEY);
    const project = await createProject(alice, 'SSE Cylinder');
    await saveManualVersion(alice, project.projectId, 'cube(10);');

    const response = await alice
      .post(`/api/projects/${project.projectId}/ai`)
      .send({ prompt: 'Turn it into a cylinder' });
    assert.equal(response.status, 201);
    assert.equal(versionOf(response).scadCode, 'cylinder(h = 25, r = 10);');

    const usageRows = await pool.query<{
      status: string;
      prompt_tokens: number | null;
      completion_tokens: number | null;
    }>(
      'SELECT status, prompt_tokens, completion_tokens FROM ai_requests WHERE project_id = $1',
      [project.projectId],
    );
    assert.equal(usageRows.rows.length, 1);
    assert.equal(usageRows.rows[0].status, 'success');
    assert.equal(usageRows.rows[0].prompt_tokens, 120);
    assert.equal(usageRows.rows[0].completion_tokens, 45);
  });
});
