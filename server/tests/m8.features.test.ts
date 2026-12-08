import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import {
  analyzeMeshIslands,
  exportGeometryWithoutIsland,
} from '../../client/src/lib/meshIslands';
import {
  extractScadParameters,
  updateScadParameter,
} from '../../client/src/lib/scadParams';
import {
  applyScadMirror,
  applyScadPlaneCut,
  applyScadRotate,
  applyScadScale,
} from '../../client/src/lib/scadTransforms';
import { computeStlPrintStats } from '../../client/src/lib/stlPrintStats';
import {
  createTestApp,
  createTestAppWithAi,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'm8-features-1';
const TEST_AI_TIMEOUT_MS = 180000;
const BASE_URL = 'https://llm.example.com/v1';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const MODEL = 'printsmith-m8-model';
const API_KEY = 'sk-m8-secret-9999';

const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

interface AiModelOption {
  id: string;
  label: string;
  supportsVision: boolean | null;
}

interface AiUsageEntry {
  aiRequestId: number;
  model: string;
  status: string;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  createdAt: string;
}

interface AiUsageSummary {
  totalRequests: number;
  successCount: number;
  errorCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  averageLatencyMs: number | null;
  recent: AiUsageEntry[];
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  scadCode: string;
}

interface ProjectDetail {
  projectId: number;
  latestVersion: VersionDetail;
}

interface RecordedHttpCall {
  endpoint: string;
  method: string;
  redirect: string | undefined;
  authorization: string | null;
  payload: unknown;
}

interface ChatPayload {
  model: string;
  messages: { role: string; content: unknown }[];
}

interface TextPart {
  type: string;
  text: string;
}

interface ImageUrlPart {
  type: string;
  image_url: { url: string };
}

interface LaserHighlightPayload {
  color: string;
  minX: number | null;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  pointCount: number;
}

interface StlBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

function assertErrorJson(response: request.Response, expectedStatus: number): void {
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok((response.body.error as string).length > 0);
}

function assertNear(actual: number, expected: number, tolerance: number): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function versionOf(response: request.Response): VersionDetail {
  return response.body.version as VersionDetail;
}

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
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

async function configureAi(
  agent: request.Agent,
  baseUrl: string,
  model: string,
  apiKey: string,
): Promise<void> {
  const response = await agent.put('/api/settings/ai').send({ baseUrl, model, apiKey });
  assert.equal(response.status, 200);
}

// Minimal valid 16x16 grayscale PNG (8-byte signature + IHDR + IEND).
function buildMinimalPngBuffer(): Buffer {
  const ihdrCrc = Buffer.from([0x6c, 0x89, 0x67, 0x3b]);
  const iendCrc = Buffer.from([0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    Buffer.from([
      0x00, 0x00, 0x00, 0x10,
      0x00, 0x00, 0x00, 0x10,
      0x08, 0x00, 0x00, 0x00, 0x00,
    ]),
    ihdrCrc,
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('IEND', 'ascii'),
    iendCrc,
  ]);
}

// Minimal valid 16x16 JPEG header (SOI + SOF0 + EOI).
function buildMinimalJpegBuffer(): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0,
    0x00, 0x08,
    0x08,
    0x00, 0x10,
    0x00, 0x10,
    0x01,
    0xff, 0xd9,
  ]);
}

function buildSampleHighlight(color: string, offsetX: number): LaserHighlightPayload {
  return {
    color,
    minX: offsetX,
    minY: -5,
    minZ: 2,
    maxX: offsetX + 10,
    maxY: 5,
    maxZ: 12,
    centerX: offsetX + 5,
    centerY: 0,
    centerZ: 7,
    pointCount: 24,
  };
}

function stubHttpJson(
  responder: (endpoint: string, payload: unknown) => { status: number; body: unknown },
  recorded: RecordedHttpCall[],
): typeof fetch {
  const fetchFn: typeof fetch = (input, init) => {
    const endpoint = String(input);
    const method = init !== undefined && init.method !== undefined ? init.method : 'GET';
    const redirect = init !== undefined ? init.redirect : undefined;
    const headers = new Headers(init === undefined ? undefined : init.headers);
    let parsedPayload: unknown = null;
    if (init !== undefined && typeof init.body === 'string' && init.body.length > 0) {
      parsedPayload = JSON.parse(init.body) as unknown;
    }
    recorded.push({
      endpoint,
      method,
      redirect,
      authorization: headers.get('Authorization'),
      payload: parsedPayload,
    });
    const reply = responder(endpoint, parsedPayload);
    return Promise.resolve(
      new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  };
  return fetchFn;
}

async function countAiRequests(pool: Pool, projectId: number): Promise<number> {
  const result = await pool.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM ai_requests WHERE project_id = $1',
    [projectId],
  );
  return Number(result.rows[0].count);
}

async function compileScadToGeometry(scadCode: string): Promise<THREE.BufferGeometry> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const instance = await OpenSCAD({
    noInitialRun: true,
    print: (text: string) => {
      stdoutLines.push(text);
    },
    printErr: (text: string) => {
      stderrLines.push(text);
    },
    instantiateWasm: (imports: unknown, receiveInstance: (wasmInstance: unknown) => void) => {
      return WebAssembly.instantiate(
        readFileSync(OPENSCAD_WASM_PATH),
        imports as WebAssembly.Imports,
      ).then((result) => {
        receiveInstance(result.instance);
        return result.instance.exports;
      });
    },
  });

  instance.FS.writeFile('/input.scad', scadCode);
  const exitCode = instance.callMain([
    '/input.scad',
    '--backend=manifold',
    '--export-format=binstl',
    '-o',
    '/output.stl',
  ]);
  assert.equal(
    exitCode,
    0,
    `OpenSCAD exited with ${exitCode}: ${stderrLines.join('\n') || stdoutLines.join('\n')}`,
  );
  const stlBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' }).slice();
  const arrayBuffer = new Uint8Array(stlBytes).buffer;
  return new STLLoader().parse(arrayBuffer);
}

function measureGeometryBounds(geometry: THREE.BufferGeometry): StlBounds {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  assert.ok(box !== null, 'compiled STL geometry must have a bounding box');
  return {
    minX: box.min.x,
    minY: box.min.y,
    minZ: box.min.z,
    maxX: box.max.x,
    maxY: box.max.y,
    maxZ: box.max.z,
    sizeX: box.max.x - box.min.x,
    sizeY: box.max.y - box.min.y,
    sizeZ: box.max.z - box.min.z,
  };
}

function buildMultiBoxGeometry(
  boxes: { minX: number; minY: number; minZ: number; sizeX: number; sizeY: number; sizeZ: number }[],
): THREE.BufferGeometry {
  const perBoxFloats: Float32Array[] = [];
  let totalFloats = 0;

  for (const spec of boxes) {
    const boxGeom = new THREE.BoxGeometry(spec.sizeX, spec.sizeY, spec.sizeZ);
    boxGeom.translate(
      spec.minX + spec.sizeX / 2,
      spec.minY + spec.sizeY / 2,
      spec.minZ + spec.sizeZ / 2,
    );
    const nonIndexed = boxGeom.toNonIndexed();
    const posAttr = nonIndexed.getAttribute('position');
    const coords = new Float32Array(posAttr.count * 3);
    let idx = 0;
    while (idx < posAttr.count) {
      coords[idx * 3] = posAttr.getX(idx);
      coords[idx * 3 + 1] = posAttr.getY(idx);
      coords[idx * 3 + 2] = posAttr.getZ(idx);
      idx += 1;
    }
    perBoxFloats.push(coords);
    totalFloats += coords.length;
    boxGeom.dispose();
    nonIndexed.dispose();
  }

  const merged = new Float32Array(totalFloats);
  let writeOffset = 0;
  for (const chunk of perBoxFloats) {
    merged.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }

  const combined = new THREE.BufferGeometry();
  combined.setAttribute('position', new THREE.BufferAttribute(merged, 3));
  return combined;
}

describe('Milestone 8 API & Domain Features', () => {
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

  describe('GET /api/settings/ai/models', () => {
    it('requires auth (401) and rejects unconfigured settings (400)', async () => {
      assertErrorJson(await request(app).get('/api/settings/ai/models'), 401);

      const alice = await signUp(app, 'alice');
      const unconfigured = await alice.get('/api/settings/ai/models');
      assertErrorJson(unconfigured, 400);
      assert.ok((unconfigured.body.error as string).includes('settings'));
    });

    it('normalizes, deduplicates, and sorts Gemini models with vision flags', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => ({
          status: 200,
          body: {
            data: [
              { id: 'models/text-embedding-004' },
              { id: 'models/gemini-2.5-flash' },
              { id: 'models/gemini-2.5-flash' },
              { id: 'models/gemini-1.5-pro' },
            ],
          },
        }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, GEMINI_BASE_URL, 'gemini-2.5-flash', API_KEY);

      const response = await alice.get('/api/settings/ai/models');
      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(response.body), ['models']);

      const models = response.body.models as AiModelOption[];
      assert.deepEqual(models, [
        { id: 'gemini-1.5-pro', label: 'gemini-1.5-pro', supportsVision: true },
        { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash', supportsVision: true },
        { id: 'text-embedding-004', label: 'text-embedding-004', supportsVision: null },
      ]);

      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].endpoint, `${GEMINI_BASE_URL}/models`);
      assert.equal(recorded[0].method, 'GET');
      assert.equal(recorded[0].redirect, 'error');
      assert.equal(recorded[0].authorization, `Bearer ${API_KEY}`);
    });

    it('parses Venice AI model_spec capabilities and display names', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => ({
          status: 200,
          body: {
            data: [
              {
                id: 'qwen-2.5-vl',
                model_spec: {
                  name: 'Qwen 2.5 VL',
                  capabilities: { supportsVision: true },
                },
              },
              {
                id: 'llama-3.3-70b',
                model_spec: {
                  name: 'Llama 3.3 70B',
                  capabilities: { supportsVision: false },
                },
              },
            ],
          },
        }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, VENICE_BASE_URL, 'llama-3.3-70b', API_KEY);

      const response = await alice.get('/api/settings/ai/models');
      assert.equal(response.status, 200);

      const models = response.body.models as AiModelOption[];
      assert.deepEqual(models, [
        { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', supportsVision: false },
        { id: 'qwen-2.5-vl', label: 'Qwen 2.5 VL', supportsVision: true },
      ]);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].redirect, 'error');
    });

    it('redacts the stored API key when upstream /models returns an error echoing it', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => ({
          status: 401,
          body: { error: { message: `Invalid key ${API_KEY} provided` } },
        }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);

      const response = await alice.get('/api/settings/ai/models');
      assertErrorJson(response, 502);
      const message = response.body.error as string;
      assert.ok(!message.includes(API_KEY), 'error message must never echo stored API key');
      assert.ok(message.includes('[REDACTED]'), 'error message must mark redacted API key');
      assert.equal(recorded[0].redirect, 'error');
    });
  });

  describe('GET /api/settings/ai/usage & token accounting', () => {
    it('requires auth, starts at zero, tracks success/error totals, omits raw payloads, and isolates users', async () => {
      assertErrorJson(await request(app).get('/api/settings/ai/usage'), 401);

      let callIndex = 0;
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => {
          callIndex += 1;
          if (callIndex === 1) {
            return {
              status: 200,
              body: {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: '```openscad\ncube([12, 12, 12]);\n```',
                    },
                  },
                ],
                usage: {
                  prompt_tokens: 320,
                  completion_tokens: 140,
                },
              },
            };
          }
          return {
            status: 500,
            body: { error: { message: 'Upstream engine failure' } },
          };
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      const bob = await signUp(stubbedApp, 'bob');

      const initialUsage = await alice.get('/api/settings/ai/usage');
      assert.equal(initialUsage.status, 200);
      assert.deepEqual(initialUsage.body, {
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

      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Token Accounting');

      const okRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make a 12mm cube' });
      assert.equal(okRes.status, 201);

      const failRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Trigger an error' });
      assertErrorJson(failRes, 502);

      const afterUsage = await alice.get('/api/settings/ai/usage');
      assert.equal(afterUsage.status, 200);
      const summary = afterUsage.body.usage as AiUsageSummary;
      assert.equal(summary.totalRequests, 2);
      assert.equal(summary.successCount, 1);
      assert.equal(summary.errorCount, 1);
      assert.equal(summary.totalPromptTokens, 320);
      assert.equal(summary.totalCompletionTokens, 140);
      assert.equal(typeof summary.averageLatencyMs, 'number');
      assert.ok((summary.averageLatencyMs as number) >= 0);
      assert.equal(summary.recent.length, 2);

      const expectedKeys = [
        'aiRequestId',
        'completionTokens',
        'createdAt',
        'durationMs',
        'model',
        'promptTokens',
        'status',
      ];
      for (const entry of summary.recent) {
        assert.deepEqual(Object.keys(entry).sort(), expectedKeys);
        assert.equal('rawResponse' in entry, false);
        assert.equal('errorMessage' in entry, false);
        assert.equal('raw_response' in entry, false);
        assert.equal('error_message' in entry, false);
        assert.equal(entry.model, MODEL);
        assert.ok(!Number.isNaN(Date.parse(entry.createdAt)));
      }

      assert.equal(summary.recent[0].status, 'error');
      assert.equal(summary.recent[0].promptTokens, null);
      assert.equal(summary.recent[0].completionTokens, null);

      assert.equal(summary.recent[1].status, 'success');
      assert.equal(summary.recent[1].promptTokens, 320);
      assert.equal(summary.recent[1].completionTokens, 140);

      const explicitLlmUsage = await alice.get('/api/settings/ai/usage?kind=llm');
      assert.equal(explicitLlmUsage.status, 200);
      assert.deepEqual(explicitLlmUsage.body, afterUsage.body);

      assertErrorJson(await alice.get('/api/settings/ai/usage?kind=bogus'), 400);
      assertErrorJson(await alice.get('/api/settings/ai/usage?kind='), 400);
      assertErrorJson(await alice.get('/api/settings/ai/usage?kind=llm&kind=mesh'), 400);

      const bobUsage = await bob.get('/api/settings/ai/usage');
      assert.equal(bobUsage.status, 200);
      assert.deepEqual(bobUsage.body, {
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
  });

  describe('Branch-aware ancestor prompt history', () => {
    it('includes active branch ancestor prompts and excludes abandoned branch prompts after restore', async () => {
      const recorded: RecordedHttpCall[] = [];
      let replyIndex = 0;
      const replies = [
        '```openscad\ncube([40, 20, 10]);\n```',
        '```openscad\ncube([40, 20, 10]); translate([0, 0, 10]) cylinder(h = 30, r = 4);\n```',
        '```openscad\ncube([50, 20, 10]);\n```',
      ];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => {
          const content = replies[replyIndex];
          replyIndex += 1;
          return {
            status: 200,
            body: { choices: [{ message: { role: 'assistant', content } }] },
          };
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Branch History');
      const v1 = project.latestVersion;
      assert.equal(v1.source, 'blank');

      const v2Res = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Create a 40mm desk bracket' });
      assert.equal(v2Res.status, 201);
      const v2 = versionOf(v2Res);
      assert.equal(v2.parentVersionId, v1.versionId);

      const v3Res = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Add huge spikes on top' });
      assert.equal(v3Res.status, 201);
      const v3 = versionOf(v3Res);
      assert.equal(v3.parentVersionId, v2.versionId);

      const v4Res = await alice
        .post(`/api/projects/${project.projectId}/versions/${v2.versionId}/restore`)
        .send({});
      assert.equal(v4Res.status, 201);
      const v4 = versionOf(v4Res);
      assert.equal(v4.source, 'restore');
      assert.equal(v4.parentVersionId, v2.versionId);

      const v5Res = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Make the bracket 10mm wider' });
      assert.equal(v5Res.status, 201);
      const v5 = versionOf(v5Res);
      assert.equal(v5.parentVersionId, v4.versionId);

      assert.equal(recorded.length, 3);
      const v5Payload = recorded[2].payload as ChatPayload;
      const v5UserText = v5Payload.messages[1].content as string;
      assert.ok(v5UserText.includes('Recent edit history'));
      assert.ok(
        v5UserText.includes('Create a 40mm desk bracket'),
        'v5 prompt must include active branch ancestor v2 prompt',
      );
      assert.ok(
        !v5UserText.includes('Add huge spikes on top'),
        'v5 prompt must NOT include abandoned branch v3 prompt',
      );
      assert.ok(v5UserText.includes('Make the bracket 10mm wider'));
    });
  });

  describe('Multi-color laserHighlights & viewportSnapshot', () => {
    it('attaches viewportSnapshot as image_url and injects Red and Green laser mm coordinates', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => ({
          status: 200,
          body: {
            choices: [
              { message: { role: 'assistant', content: '```openscad\ncube([20, 10, 12]);\n```' } },
            ],
          },
        }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Laser Viewport');

      const pngDataUrl = `data:image/png;base64,${buildMinimalPngBuffer().toString('base64')}`;
      const redHighlight: LaserHighlightPayload = {
        color: 'red',
        minX: -12.5,
        minY: -4,
        minZ: 0,
        maxX: -2.5,
        maxY: 4,
        maxZ: 10,
        centerX: -7.5,
        centerY: 0,
        centerZ: 5,
        pointCount: 42,
      };
      const greenHighlight: LaserHighlightPayload = {
        color: 'green',
        minX: 4,
        minY: -3.25,
        minZ: 6,
        maxX: 14,
        maxY: 3.25,
        maxZ: 15,
        centerX: 9,
        centerY: 0,
        centerZ: 10.5,
        pointCount: 19,
      };

      const response = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({
          prompt: 'Round the red corner and add a hole at the green marker',
          viewportSnapshot: pngDataUrl,
          laserHighlights: [redHighlight, greenHighlight],
        });
      assert.equal(response.status, 201);

      assert.equal(recorded.length, 1);
      const payload = recorded[0].payload as ChatPayload;
      const parts = payload.messages[1].content as (TextPart | ImageUrlPart)[];
      assert.equal(Array.isArray(parts), true);

      const mainText = (parts[0] as TextPart).text;
      assert.ok(mainText.includes('Red region: bounds [-12.5..-2.5, -4..4, 0..10] mm'));
      assert.ok(mainText.includes('center [-7.5, 0, 5] mm (42 points)'));
      assert.ok(mainText.includes('Green region: bounds [4..14, -3.25..3.25, 6..15] mm'));
      assert.ok(mainText.includes('center [9, 0, 10.5] mm (19 points)'));

      let foundSnapshotPart = false;
      for (const part of parts) {
        if (part.type === 'image_url') {
          const imagePart = part as ImageUrlPart;
          if (imagePart.image_url.url === pngDataUrl) {
            foundSnapshotPart = true;
          }
        }
      }
      assert.equal(foundSnapshotPart, true, 'outgoing LLM payload must attach snapshot image_url');
    });

    it('rejects malformed viewportSnapshot and invalid laserHighlights with 400 and logs no AI requests', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpJson(() => ({
          status: 200,
          body: { choices: [{ message: { role: 'assistant', content: '```openscad\ncube(5);\n```' } }] },
        }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Laser Validation');
      const aiPath = `/api/projects/${project.projectId}/ai`;

      const jpegLabeledAsPng = `data:image/png;base64,${buildMinimalJpegBuffer().toString('base64')}`;
      const oversizedPayload = Buffer.alloc(512 * 1024 + 1, 0x41);
      const oversizedSnapshot = `data:image/png;base64,${oversizedPayload.toString('base64')}`;

      const nineHighlights: LaserHighlightPayload[] = [];
      for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
        nineHighlights.push(buildSampleHighlight('red', index * 10));
      }

      const invertedBounds = buildSampleHighlight('blue', 0);
      invertedBounds.minX = 20;
      invertedBounds.maxX = 10;

      const zeroPointCount = buildSampleHighlight('yellow', 0);
      zeroPointCount.pointCount = 0;

      const negativePointCount = buildSampleHighlight('green', 0);
      negativePointCount.pointCount = -2;

      const nonFiniteCoord = buildSampleHighlight('red', 0);
      nonFiniteCoord.minX = null;

      const invalidBodies: unknown[] = [
        { prompt: 'Check URL', viewportSnapshot: 'https://example.com/snap.png' },
        { prompt: 'Check MIME mismatch', viewportSnapshot: jpegLabeledAsPng },
        { prompt: 'Check > 512 KB snapshot', viewportSnapshot: oversizedSnapshot },
        { prompt: 'Check > 8 highlights', laserHighlights: nineHighlights },
        { prompt: 'Check color', laserHighlights: [buildSampleHighlight('purple', 0)] },
        { prompt: 'Check non-finite coord', laserHighlights: [nonFiniteCoord] },
        { prompt: 'Check minX > maxX', laserHighlights: [invertedBounds] },
        { prompt: 'Check pointCount 0', laserHighlights: [zeroPointCount] },
        { prompt: 'Check pointCount -2', laserHighlights: [negativePointCount] },
      ];

      for (const body of invalidBodies) {
        const res = await alice.post(aiPath).send(body as object);
        assertErrorJson(res, 400);
      }

      assert.equal(recorded.length, 0, 'invalid requests must never reach the LLM');
      assert.equal(await countAiRequests(pool, project.projectId), 0);
    });
  });

  describe('Client pure domain modules & OpenSCAD WASM verification', () => {
    it('computeStlPrintStats measures 10x10x10 box and empty geometry accurately', async () => {
      const emptyStats = computeStlPrintStats(new THREE.BufferGeometry());
      assert.deepEqual(emptyStats, {
        volumeCm3: 0,
        estimatedWeightGrams: 0,
        triangleCount: 0,
      });

      const indexedBox = new THREE.BoxGeometry(10, 10, 10);
      const indexedStats = computeStlPrintStats(indexedBox);
      assert.deepEqual(indexedStats, {
        volumeCm3: 1,
        estimatedWeightGrams: 0.43,
        triangleCount: 12,
      });
      indexedBox.dispose();

      const compiledBox = await compileScadToGeometry('cube([10, 10, 10]);');
      const compiledStats = computeStlPrintStats(compiledBox);
      assert.deepEqual(compiledStats, {
        volumeCm3: 1,
        estimatedWeightGrams: 0.43,
        triangleCount: 12,
      });
      compiledBox.dispose();
    });

    it('analyzeMeshIslands & exportGeometryWithoutIsland split islands, export 24-tri binary STL, and reject single-solid removal', async () => {
      const wasmThreeCubes = await compileScadToGeometry([
        'cube([10, 10, 10]);',
        'translate([30, 0, 0]) cube([10, 10, 10]);',
        'translate([60, 0, 0]) cube([10, 10, 10]);',
      ].join('\n'));
      const wasmAnalysis = analyzeMeshIslands(wasmThreeCubes);
      assert.equal(wasmAnalysis.islandCount, 3);
      assert.equal(wasmAnalysis.triangleIslandIds.length, 36);

      const wasmExported = exportGeometryWithoutIsland(wasmThreeCubes, 1);
      assert.equal(wasmExported.byteLength, 84 + 24 * 50);
      const wasmReparsed = new STLLoader().parse(wasmExported);
      const wasmReparsedStats = computeStlPrintStats(wasmReparsed);
      assert.equal(wasmReparsedStats.triangleCount, 24);
      assertNear(wasmReparsedStats.volumeCm3, 2, 1e-3);
      assert.equal(analyzeMeshIslands(wasmReparsed).islandCount, 2);
      wasmThreeCubes.dispose();
      wasmReparsed.dispose();

      // Deterministic distinct-size 3-island mesh: removing island 1 (2.0 cm³)
      // leaves island 0 (1.0 cm³) + island 2 (3.0 cm³) = 4.0 cm³.
      const distinctCubes = buildMultiBoxGeometry([
        { minX: 0, minY: 0, minZ: 0, sizeX: 10, sizeY: 10, sizeZ: 10 },
        { minX: 30, minY: 0, minZ: 0, sizeX: 20, sizeY: 10, sizeZ: 10 },
        { minX: 70, minY: 0, minZ: 0, sizeX: 30, sizeY: 10, sizeZ: 10 },
      ]);
      const distinctAnalysis = analyzeMeshIslands(distinctCubes);
      assert.equal(distinctAnalysis.islandCount, 3);
      assert.deepEqual(distinctAnalysis.islandTriangleCounts, [12, 12, 12]);

      const distinctExported = exportGeometryWithoutIsland(distinctCubes, 1);
      assert.equal(distinctExported.byteLength, 1284);
      assert.equal(new DataView(distinctExported).getUint32(80, true), 24);
      const distinctReparsed = new STLLoader().parse(distinctExported);
      const distinctStats = computeStlPrintStats(distinctReparsed);
      assert.equal(distinctStats.triangleCount, 24);
      assert.equal(distinctStats.volumeCm3, 4);
      distinctCubes.dispose();
      distinctReparsed.dispose();

      const singleCube = new THREE.BoxGeometry(10, 10, 10);
      assert.throws(() => exportGeometryWithoutIsland(singleCube, 0), /single-solid/);
      singleCube.dispose();
    });

    it('extractScadParameters & updateScadParameter parse top-level vars with range hints and preserve comments', () => {
      const scadSource = [
        '$fn = 64;',
        '// commented_out = 99;',
        '/* block_ignored = 88;',
        '   still_ignored = 77; */',
        'bracket_width = 40; // [10:100] overall width',
        '  wall_thickness = 2.5; // thickness in mm',
        '',
        'module helper() {',
        '  local_offset = 12;',
        '  cube([bracket_width, local_offset, wall_thickness]);',
        '}',
        '',
        'helper();',
      ].join('\n');

      const params = extractScadParameters(scadSource);
      assert.equal(params.length, 2);
      assert.deepEqual(params[0], {
        name: 'bracket_width',
        value: 40,
        min: 10,
        max: 100,
        step: 1,
        comment: '[10:100] overall width',
        lineIndex: 4,
      });
      assert.equal(params[1].name, 'wall_thickness');
      assert.equal(params[1].value, 2.5);
      assert.equal(params[1].comment, 'thickness in mm');

      const updated = updateScadParameter(scadSource, 'bracket_width', 65);
      const updatedLines = updated.split('\n');
      assert.equal(updatedLines[4], 'bracket_width = 65; // [10:100] overall width');
      assert.equal(updatedLines[0], '$fn = 64;');
      assert.equal(updatedLines[1], '// commented_out = 99;');
      assert.equal(updatedLines[5], '  wall_thickness = 2.5; // thickness in mm');
    });

    it('compiles applyScadRotate, applyScadScale, applyScadMirror, and off-origin applyScadPlaneCut via OpenSCAD WASM', async () => {
      const boxScad = 'cube([10, 20, 30]);';

      const rotatedScad = applyScadRotate(boxScad, 'x', 90);
      const rotatedGeom = await compileScadToGeometry(rotatedScad);
      const rotatedBounds = measureGeometryBounds(rotatedGeom);
      assertNear(rotatedBounds.sizeX, 10, 1e-4);
      assertNear(rotatedBounds.sizeY, 30, 1e-4);
      assertNear(rotatedBounds.sizeZ, 20, 1e-4);
      assertNear(rotatedBounds.minY, -30, 1e-4);
      assertNear(rotatedBounds.maxY, 0, 1e-4);
      rotatedGeom.dispose();

      const scaledScad = applyScadScale(boxScad, 2, 0.5, 1.5);
      const scaledGeom = await compileScadToGeometry(scaledScad);
      const scaledBounds = measureGeometryBounds(scaledGeom);
      assertNear(scaledBounds.sizeX, 20, 1e-4);
      assertNear(scaledBounds.sizeY, 10, 1e-4);
      assertNear(scaledBounds.sizeZ, 45, 1e-4);
      scaledGeom.dispose();

      const mirroredScad = applyScadMirror('translate([5, 0, 0]) cube([10, 20, 30]);', 'x');
      const mirroredGeom = await compileScadToGeometry(mirroredScad);
      const mirroredBounds = measureGeometryBounds(mirroredGeom);
      assertNear(mirroredBounds.minX, -15, 1e-4);
      assertNear(mirroredBounds.maxX, -5, 1e-4);
      assertNear(mirroredBounds.sizeX, 10, 1e-4);
      assertNear(mirroredBounds.sizeY, 20, 1e-4);
      assertNear(mirroredBounds.sizeZ, 30, 1e-4);
      mirroredGeom.dispose();

      // Off-origin model: Z spans [5..35] (height 30). Cut at cutZMm = 12 (world Z = 17).
      const offOriginScad = 'translate([10, 20, 5]) cube([10, 20, 30]);';
      const offOriginGeom = await compileScadToGeometry(offOriginScad);
      const offOriginBounds = measureGeometryBounds(offOriginGeom);
      assertNear(offOriginBounds.minZ, 5, 1e-4);
      assertNear(offOriginBounds.maxZ, 35, 1e-4);
      offOriginGeom.dispose();

      const aboveCutScad = applyScadPlaneCut(offOriginScad, 'above', 12, {
        minZ: offOriginBounds.minZ,
        maxZ: offOriginBounds.maxZ,
        maxExtent: Math.max(offOriginBounds.sizeX, offOriginBounds.sizeY, offOriginBounds.sizeZ),
      });
      const aboveCutGeom = await compileScadToGeometry(aboveCutScad);
      const aboveBounds = measureGeometryBounds(aboveCutGeom);
      assertNear(aboveBounds.minX, 10, 1e-4);
      assertNear(aboveBounds.maxX, 20, 1e-4);
      assertNear(aboveBounds.minY, 20, 1e-4);
      assertNear(aboveBounds.maxY, 40, 1e-4);
      assertNear(aboveBounds.minZ, 0, 1e-4);
      assertNear(aboveBounds.maxZ, 18, 1e-4);
      assertNear(aboveBounds.sizeZ, 18, 1e-4);
      aboveCutGeom.dispose();

      const belowCutScad = applyScadPlaneCut(offOriginScad, 'below', 12, {
        minZ: offOriginBounds.minZ,
        maxZ: offOriginBounds.maxZ,
        maxExtent: Math.max(offOriginBounds.sizeX, offOriginBounds.sizeY, offOriginBounds.sizeZ),
      });
      const belowCutGeom = await compileScadToGeometry(belowCutScad);
      const belowBounds = measureGeometryBounds(belowCutGeom);
      assertNear(belowBounds.minZ, 5, 1e-4);
      assertNear(belowBounds.maxZ, 17, 1e-4);
      assertNear(belowBounds.sizeZ, 12, 1e-4);
      belowCutGeom.dispose();
    });
  });
});
