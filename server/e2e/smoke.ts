import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type ConsoleMessage, type Locator, type Page, type Response } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { createTestApp, resetDatabase, setupTestDatabase } from '../tests/testDatabase';

// Full-workflow browser E2E suite: real Express + Vite + headless Chromium
// (software WebGL) against TEST_DATABASE_URL, plus an in-process mock
// OpenAI-compatible server so AI Settings and AI generation run offline.

const RENDER_TIMEOUT_MS = 90000;
const STEP_TIMEOUT_MS = 15000;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC_BYTES = [0xff, 0xd8, 0xff];
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const NARROW_VIEWPORT = { width: 390, height: 844 };

const PASSWORD = 'password123';
const PROJECT_TITLE = 'E2E Demo Bracket';
const PROJECT_DESCRIPTION = 'Parametric desk bracket with 10mm base.';
const STARTER_DIMENSIONS = '10.0 × 10.0 × 10.0 mm';
const MANUAL_CODE = 'cube([20, 15, 10]);';
const MANUAL_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const BROKEN_SCAD = 'cube(10';
const FIXED_SCAD = 'cube([18, 18, 18]);';
const FIXED_DIMENSIONS = '18.0 × 18.0 × 18.0 mm';

const UPLOAD_FILENAME = 'e2e-contrast.png';
const EDITED_FILENAME = 'e2e-contrast-edited.png';
const LITHOPHANE_FILENAME = 'e2e-contrast-edited-lithophane.png';
const UPLOAD_WIDTH_PX = 160;
const UPLOAD_HEIGHT_PX = 100;
const LITHOPHANE_WIDTH_MM = 40;
const LITHOPHANE_MAX_THICKNESS_MM = 3;

const MOCK_MODEL = 'printsmith-e2e-mock';
const PICKER_VISION_MODEL_ID = 'mock-vision-cad';
const PICKER_VISION_MODEL_NAME = 'Mock Vision CAD';
const PICKER_TEXT_MODEL_ID = 'mock-text-only';
const PICKER_TEXT_MODEL_NAME = 'Mock Text Only';
const MOCK_PROMPT_TOKENS = 180;
const MOCK_COMPLETION_TOKENS = 95;
const MOCK_API_KEY = 'sk-e2e-test-key-9876';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const VENICE_MODEL = 'qwen3-vl-235b-a22b';
const AI_PROMPT = 'Make a 25mm tall cylinder';
const AI_DIMENSIONS = '20.0 × 20.0 × 25.0 mm';
const MOCK_CYLINDER_SCAD = [
  '// Mock AI output: a 25 mm tall cylinder with a 20 mm diameter',
  'height = 25; // mm',
  'radius = 10; // mm',
  'cylinder(h = height, r = radius, $fn = 64);',
].join('\n');

const M8_PROJECT_TITLE = 'E2E M8 Parametric Studio';
const PARAMETRIC_SCAD = [
  'width = 20; // [10:60]',
  'depth = 15;',
  'height = 10;',
  'cube([width, depth, height]);',
].join('\n');
const PARAMETRIC_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const PARAMETRIC_WIDENED_DIMENSIONS = '30.0 × 15.0 × 10.0 mm';
const PARAMETRIC_ROTATED_DIMENSIONS = '10.0 × 15.0 × 30.0 mm';
const PARAMETRIC_CUT_DIMENSIONS = '10.0 × 15.0 × 15.0 mm';
const TWO_OBJECT_SCAD = [
  'cube([10, 10, 10]);',
  'translate([25, 0, 0]) cube([10, 10, 10]);',
].join('\n');
const TWO_OBJECT_DIMENSIONS = '35.0 × 10.0 × 10.0 mm';
const LASER_AI_PROMPT = 'Drill a hole at the red spot and chamfer the green edge';
const LASER_AI_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const MOCK_LASER_SCAD = [
  '// Mock AI output: parametric block edited at red & green laser marks',
  'width = 20; // [10:60]',
  'depth = 15; // [10:40]',
  'height = 10; // [5:30]',
  'difference() {',
  '  cube([width, depth, height]);',
  '  translate([width / 2, depth / 2, -1])',
  '    cylinder(h = height + 2, d = 4, $fn = 24);',
  '}',
].join('\n');

const SCREENSHOT_DIR =
  '/home/admin/.gemini/antigravity-cli/brain/d6ff670b-f206-4e81-9d2f-8169a7cb3438/scratch/screenshots';
const OBJ_FILENAME = 'box-20x15x10.obj';
const OBJ_BOX_20X15X10 = [
  '# 20x15x10 mm watertight box',
  'v 0 0 0',
  'v 20 0 0',
  'v 20 15 0',
  'v 0 15 0',
  'v 0 0 10',
  'v 20 0 10',
  'v 20 15 10',
  'v 0 15 10',
  'f 1 4 3',
  'f 1 3 2',
  'f 5 6 7',
  'f 5 7 8',
  'f 1 2 6',
  'f 1 6 5',
  'f 4 8 7',
  'f 4 7 3',
  'f 1 5 8',
  'f 1 8 4',
  'f 2 3 7',
  'f 2 7 6',
  '',
].join('\n');
const CAD_OBJ_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const STEP_FILENAME = 'cube-10x10.step';
const STEP_FIXTURE_RELATIVE_PATH =
  'node_modules/occt-import-js/test/testfiles/cube-10x10mm/Cube 10x10.stp';
const SVG_FILENAME = 'square-20mm.svg';
const SVG_SQUARE_20MM = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="20mm" viewBox="0 0 20 20">',
  '  <rect x="0" y="0" width="20" height="20" fill="#000000" />',
  '</svg>',
].join('\n');
const CAD_SVG_DIMENSIONS = '20.0 × 20.0 × 5.0 mm';
const CAD_AI_PROMPT = 'Drill a 6mm through-hole in the center of the imported box';
const LATEST_ALICE_VERSION_NUMBER = 10;

const BRAND_NAME = '3DPrintSmith';
const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const M9_PROJECT_TITLE = 'E2E M9 Inspection Studio';
const M9_PARAMETRIC_SCAD = [
  'width = 40; // [20:80]',
  'depth = 30; // [15:60]',
  'height = 12; // [6:30]',
  'wall = 3; // [2:6]',
  'difference() {',
  '  cube([width, depth, height]);',
  '  translate([wall, wall, wall])',
  '    cube([width - 2 * wall, depth - 2 * wall, height]);',
  '}',
].join('\n');
const M9_PARAMETRIC_DIMENSIONS = '40.0 × 30.0 × 12.0 mm';
const M9_OVERHANG_FLOATING_SCAD = [
  'cube([20, 20, 4]);',
  'translate([0, 0, 4]) cube([6, 20, 12]);',
  'translate([0, 0, 14]) cube([20, 20, 4]);',
  'translate([30, 0, 8]) cube([8, 8, 8]);',
].join('\n');
const M9_OVERHANG_DIMENSIONS = '38.0 × 20.0 × 18.0 mm';

const ZIP_MAGIC_BYTES = [0x50, 0x4b, 0x03, 0x04];
const M11_PROJECT_TITLE = 'E2E M11 Studio';
const M11_CUSTOMIZER_SCAD = [
  'block_w = 24; // [12:60]',
  'tag_label = "PS"; // Label text',
  'add_boss = false; // Add top boss',
  'shape_mode = "box"; // [box:Box, wide:Wide Box]',
  '',
  'eff_w = (shape_mode == "wide") ? block_w + 10 : block_w;',
  'union() {',
  '  cube([eff_w, 16, 8]);',
  '  if (add_boss) {',
  '    translate([eff_w - 6, 11, 7.9]) cube([4, 4, 4.1]);',
  '  }',
  '  translate([eff_w / 2, 7, 7.8])',
  '    linear_extrude(height = 1.2)',
  '      text(tag_label, size = 5, halign = "center", valign = "center", font = "Liberation Sans:style=Bold");',
  '}',
].join('\n');
const M11_CUSTOMIZER_BASE_DIMENSIONS = '24.0 × 16.0 × 9.0 mm';
const M11_CUSTOMIZER_WIDENED_DIMENSIONS = '30.0 × 16.0 × 9.0 mm';
const M11_CUSTOMIZER_BOSS_DIMENSIONS = '30.0 × 16.0 × 12.0 mm';
const M11_CUSTOMIZER_ENUM_DIMENSIONS = '40.0 × 16.0 × 12.0 mm';
const M11_CUSTOMIZER_BOB_DIMENSIONS = '34.0 × 16.0 × 12.0 mm';
const M11_LITHO_FILENAME = 'm11-litho.png';
const M11_FLOATING_BOX_SCAD = 'translate([0, 0, 5]) cube([20, 14, 10]);';
const M11_BOX_DIMENSIONS = '20.0 × 14.0 × 10.0 mm';
const M11_RESIZED_DIMENSIONS = '30.0 × 21.0 × 15.0 mm';
const M11_STAMPED_DIMENSIONS = '30.0 × 21.0 × 16.2 mm';
const M11_BOSL2_SCAD = [
  'include <BOSL2/std.scad>',
  'cuboid([36, 24, 14], rounding=3, edges="Z", anchor=BOTTOM);',
].join('\n');
const M11_BOSL2_DIMENSIONS = '36.0 × 24.0 × 14.0 mm';
const M11_MCAD_SCAD = [
  'use <MCAD/gears.scad>;',
  'linear_extrude(height = 6) gear(number_of_teeth = 14, circular_pitch = 260);',
].join('\n');

const M12_PROJECT_TITLE = 'Organic Mesh E2E';
const M12_REFERENCE_FILENAME = 'm12-reference.png';
const M12_SELF_HOSTED_GPU = 'Mock Radeon AI PRO R9700';
const M12_SELF_HOSTED_MODEL = 'Hunyuan3D-2';
const M12_SELF_HOSTED_PROMPT = 'Naruto figurine on rock';
const M12_SELF_HOSTED_FILENAME = 'naruto-figurine-on-rock.stl';
const M12_SELF_HOSTED_DIMENSIONS = '20.0 × 15.0 × 10.0 mm';
const M12_MESHY_API_KEY = 'meshy-e2e-key-9999';
const M12_MESHY_PROMPT = 'Stylized anime statue';
const M12_MESHY_FILENAME = 'stylized-anime-statue.stl';
const M12_MESHY_TASK_ID = 'task-e2e-1';
const M12_MESHY_DIMENSIONS = '24.0 × 16.0 × 12.0 mm';
const M12_MESHY_PRESET_URL = 'https://api.meshy.ai';
const M12_TRIPO_PRESET_URL = 'https://api.tripo3d.ai';
const M12_SELF_HOSTED_PRESET_URL = 'http://localhost:8085';
const GLB_CHUNK_TYPE_JSON = 0x4e4f534a;
const GLB_CHUNK_TYPE_BIN = 0x004e4942;

interface MockContentPart {
  type: string;
  text: string | undefined;
  image_url: { url: string } | undefined;
}

interface MockChatMessage {
  role: string;
  content: string | MockContentPart[];
}

interface MockChatRequestBody {
  model: string;
  max_tokens: number | undefined;
  messages: MockChatMessage[];
}

interface RecordedLlmRequest {
  authorization: string | null;
  body: MockChatRequestBody;
}

interface RecordedSelfHostedMeshRequest {
  authorization: string | null;
  prompt: string | null;
  imageDataUrl: string | null;
}

interface RecordedMeshySummary {
  testCount: number;
  createPrompts: string[];
  pollCount: number;
  downloadCount: number;
  downloadAuthorizations: Array<string | null>;
}

interface MockSelfHostedGenerateBody {
  prompt: string | null | undefined;
  imageDataUrl: string | null | undefined;
}

interface MockMeshyCreateBody {
  prompt: string | undefined;
}

interface AuditTarget {
  label: string;
  page: Page;
  path: string;
  waitUntilReady: () => Promise<void>;
}

class FailureTracker {
  private failures: string[] = [];
  private waiters: Array<(err: Error) => void> = [];

  record(message: string): void {
    this.failures.push(message);
    const error = new Error(message);
    for (const reject of this.waiters) {
      reject(error);
    }
    this.waiters = [];
  }

  throwIfFailed(): void {
    if (this.failures.length > 0) {
      throw new Error(this.failures.join('; '));
    }
  }

  async run<T>(stepName: string, action: () => Promise<T>): Promise<T> {
    this.throwIfFailed();
    const startedAt = Date.now();
    let activeReject: ((err: Error) => void) | null = null;
    const failurePromise = new Promise<never>((_resolve, reject) => {
      activeReject = reject;
      this.waiters.push(reject);
    });
    try {
      const result = await Promise.race([action(), failurePromise]);
      this.throwIfFailed();
      console.log(`  ✓ ${stepName} (${Date.now() - startedAt} ms)`);
      return result;
    } catch (caught) {
      console.error(`  ✗ ${stepName}`);
      if (this.failures.length > 0) {
        throw new Error(`${stepName}: ${this.failures.join('; ')}`);
      }
      throw caught;
    } finally {
      if (activeReject !== null) {
        const nextWaiters: Array<(err: Error) => void> = [];
        for (const waiter of this.waiters) {
          if (waiter !== activeReject) {
            nextWaiters.push(waiter);
          }
        }
        this.waiters = nextWaiters;
      }
    }
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: object): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

async function listenOnEphemeralPort(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to obtain an ephemeral server port');
  }
  return address.port;
}

function extractUserMessageText(messages: MockChatMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'user') {
      continue;
    }
    if (typeof message.content === 'string') {
      return message.content;
    }
    const textParts: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== undefined) {
        textParts.push(part.text);
      }
    }
    return textParts.join('\n');
  }
  return '';
}

// Minimal OpenAI-compatible /models and /chat/completions endpoints.
// Test Connection requests (max_tokens === 16) get "OK"; compile-error fix
// prompts get a repaired 18 mm cube; CAD CSG prompts get a Manifold
// difference() drilling a hole through the attached cad_<id>.stl; Laser
// Pointer prompts get a parametric block with a drilled hole; other generation
// requests get a fenced OpenSCAD cylinder. Every chat completion records its
// payload and returns token usage so AiUsageCard can display real totals.
class MockLlmServer {
  private server: http.Server;
  private port = 0;
  private requests: RecordedLlmRequest[] = [];
  private modelsRequestCount = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
  }

  async start(): Promise<void> {
    this.port = await listenOnEphemeralPort(this.server);
  }

  baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  takeRequests(): RecordedLlmRequest[] {
    const taken = this.requests;
    this.requests = [];
    return taken;
  }

  takeModelsRequestCount(): number {
    const count = this.modelsRequestCount;
    this.modelsRequestCount = 0;
    return count;
  }

  async stop(): Promise<void> {
    await closeHttpServer(this.server);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        this.modelsRequestCount += 1;
        sendJson(res, 200, {
          data: [
            {
              id: PICKER_VISION_MODEL_ID,
              model_spec: {
                name: PICKER_VISION_MODEL_NAME,
                capabilities: { supportsVision: true },
              },
            },
            {
              id: PICKER_TEXT_MODEL_ID,
              model_spec: {
                name: PICKER_TEXT_MODEL_NAME,
                capabilities: { supportsVision: false },
              },
            },
          ],
        });
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        sendJson(res, 404, { error: { message: `Unexpected mock route ${String(req.method)} ${String(req.url)}` } });
        return;
      }
      const body: MockChatRequestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const authorization = req.headers.authorization === undefined ? null : req.headers.authorization;
      this.requests.push({ authorization, body });
      let content = 'OK';
      if (body.max_tokens !== 16) {
        const userText = extractUserMessageText(body.messages);
        const requestMarker = 'User request:\n';
        const markerIndex = userText.lastIndexOf(requestMarker);
        const currentRequest = markerIndex === -1 ? userText : userText.slice(markerIndex + requestMarker.length);
        if (currentRequest.includes('OpenSCAD compile error')) {
          content = 'Fixed the syntax error:\n```openscad\n' + FIXED_SCAD + '\n```';
        } else if (currentRequest.includes(CAD_AI_PROMPT)) {
          const cadMatch = /\b(cad_[1-9]\d*\.stl)\b/.exec(userText);
          if (cadMatch === null) {
            throw new Error(`CAD CSG prompt missing cad_<id>.stl in user text: ${userText}`);
          }
          const csgScad = [
            '// Mock AI CSG edit: 6 mm through-hole drilled in imported CAD box',
            'hole_diameter = 6; // mm',
            '',
            'difference() {',
            `  import("${cadMatch[1]}");`,
            '  translate([0, 0, -1])',
            '    cylinder(h = 12, d = hole_diameter, $fn = 32);',
            '}',
          ].join('\n');
          content = 'Drilled a 6 mm center hole:\n```openscad\n' + csgScad + '\n```';
        } else if (currentRequest.includes(LASER_AI_PROMPT)) {
          content = 'Applied the edits at your red and green laser marks:\n```openscad\n' + MOCK_LASER_SCAD + '\n```';
        } else {
          content = 'Here is your part:\n```openscad\n' + MOCK_CYLINDER_SCAD + '\n```';
        }
      }
      sendJson(res, 200, {
        id: 'chatcmpl-e2e',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: MOCK_PROMPT_TOKENS,
          completion_tokens: MOCK_COMPLETION_TOKENS,
        },
      });
    });
  }
}

function buildBinaryStlBox(width: number, depth: number, height: number): Buffer {
  const vertices: Array<[number, number, number]> = [
    [0, 0, 0],
    [width, 0, 0],
    [width, depth, 0],
    [0, depth, 0],
    [0, 0, height],
    [width, 0, height],
    [width, depth, height],
    [0, depth, height],
  ];
  const triangles: Array<{ normal: [number, number, number]; indices: [number, number, number] }> = [
    { normal: [0, 0, -1], indices: [0, 3, 2] },
    { normal: [0, 0, -1], indices: [0, 2, 1] },
    { normal: [0, 0, 1], indices: [4, 5, 6] },
    { normal: [0, 0, 1], indices: [4, 6, 7] },
    { normal: [0, -1, 0], indices: [0, 1, 5] },
    { normal: [0, -1, 0], indices: [0, 5, 4] },
    { normal: [0, 1, 0], indices: [3, 7, 6] },
    { normal: [0, 1, 0], indices: [3, 6, 2] },
    { normal: [-1, 0, 0], indices: [0, 4, 7] },
    { normal: [-1, 0, 0], indices: [0, 7, 3] },
    { normal: [1, 0, 0], indices: [1, 2, 6] },
    { normal: [1, 0, 0], indices: [1, 6, 5] },
  ];

  const buffer = Buffer.alloc(84 + triangles.length * 50);
  buffer.write('PrintSmith E2E Mock Binary STL', 0, 'ascii');
  buffer.writeUInt32LE(triangles.length, 80);

  for (const [triIndex, triangle] of triangles.entries()) {
    const offset = 84 + triIndex * 50;
    buffer.writeFloatLE(triangle.normal[0], offset);
    buffer.writeFloatLE(triangle.normal[1], offset + 4);
    buffer.writeFloatLE(triangle.normal[2], offset + 8);
    for (const [cornerIndex, vertexIndex] of triangle.indices.entries()) {
      const vertex = vertices[vertexIndex];
      const vOffset = offset + 12 + cornerIndex * 12;
      buffer.writeFloatLE(vertex[0], vOffset);
      buffer.writeFloatLE(vertex[1], vOffset + 4);
      buffer.writeFloatLE(vertex[2], vOffset + 8);
    }
    buffer.writeUInt16LE(0, offset + 48);
  }
  return buffer;
}

function buildValidGlbBox(width: number, heightY: number, depthZ: number): Buffer {
  const positions = [
    0, 0, 0,
    width, 0, 0,
    width, heightY, 0,
    0, heightY, 0,
    0, 0, depthZ,
    width, 0, depthZ,
    width, heightY, depthZ,
    0, heightY, depthZ,
  ];
  const indices = [
    0, 3, 2, 0, 2, 1,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ];

  const positionByteLength = positions.length * 4;
  const indexByteLength = indices.length * 2;
  const rawBinLength = positionByteLength + indexByteLength;
  const paddedBinLength = Math.ceil(rawBinLength / 4) * 4;
  const binChunk = Buffer.alloc(paddedBinLength);
  for (const [idx, coord] of positions.entries()) {
    binChunk.writeFloatLE(coord, idx * 4);
  }
  for (const [idx, vertexIndex] of indices.entries()) {
    binChunk.writeUInt16LE(vertexIndex, positionByteLength + idx * 2);
  }

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            mode: 4,
          },
        ],
      },
    ],
    buffers: [{ byteLength: rawBinLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionByteLength, target: 34962 },
      { buffer: 0, byteOffset: positionByteLength, byteLength: indexByteLength, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 8,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [width, heightY, depthZ],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: indices.length,
        type: 'SCALAR',
        min: [0],
        max: [7],
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const paddedJsonLength = Math.ceil(jsonRaw.length / 4) * 4;
  const jsonChunk = Buffer.alloc(paddedJsonLength, 0x20);
  jsonRaw.copy(jsonChunk, 0);

  const totalLength = 12 + 8 + paddedJsonLength + 8 + paddedBinLength;
  const glb = Buffer.alloc(totalLength);
  glb.writeUInt32LE(GLB_MAGIC, 0);
  glb.writeUInt32LE(GLB_VERSION, 4);
  glb.writeUInt32LE(totalLength, 8);

  glb.writeUInt32LE(paddedJsonLength, 12);
  glb.writeUInt32LE(GLB_CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(glb, 20);

  const binHeaderOffset = 20 + paddedJsonLength;
  glb.writeUInt32LE(paddedBinLength, binHeaderOffset);
  glb.writeUInt32LE(GLB_CHUNK_TYPE_BIN, binHeaderOffset + 4);
  binChunk.copy(glb, binHeaderOffset + 8);

  return glb;
}

// Local HTTP mock for Milestone 12 Organic 3D Mesh providers:
// - Self-Hosted Hunyuan3D (/health and /generate returning watertight 20×15×10 mm binary STL)
// - Meshy API (/openapi/v2/text-to-3d test/create/poll and /downloads/mesh.glb returning
//   a real glTF 2.0 .glb box that Three.js GLTFLoader converts to 24×16×12 mm binary STL).
class MockMeshServer {
  private server: http.Server;
  private port = 0;
  private stlBox: Buffer;
  private glbBox: Buffer;
  private selfHostedRequests: RecordedSelfHostedMeshRequest[] = [];
  private meshyTestCount = 0;
  private meshyCreatePrompts: string[] = [];
  private meshyPollCount = 0;
  private meshyDownloadCount = 0;
  private meshyDownloadAuthorizations: Array<string | null> = [];

  constructor() {
    this.stlBox = buildBinaryStlBox(20, 15, 10);
    this.glbBox = buildValidGlbBox(24, 12, 16);
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
  }

  async start(): Promise<void> {
    this.port = await listenOnEphemeralPort(this.server);
  }

  baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  takeSelfHostedRequests(): RecordedSelfHostedMeshRequest[] {
    const taken = this.selfHostedRequests;
    this.selfHostedRequests = [];
    return taken;
  }

  takeMeshySummary(): RecordedMeshySummary {
    const summary: RecordedMeshySummary = {
      testCount: this.meshyTestCount,
      createPrompts: this.meshyCreatePrompts,
      pollCount: this.meshyPollCount,
      downloadCount: this.meshyDownloadCount,
      downloadAuthorizations: this.meshyDownloadAuthorizations,
    };
    this.meshyTestCount = 0;
    this.meshyCreatePrompts = [];
    this.meshyPollCount = 0;
    this.meshyDownloadCount = 0;
    this.meshyDownloadAuthorizations = [];
    return summary;
  }

  async stop(): Promise<void> {
    await closeHttpServer(this.server);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const authorization = req.headers.authorization === undefined ? null : req.headers.authorization;
      const expectedMeshyAuth = `Bearer ${M12_MESHY_API_KEY}`;

      if (req.method === 'GET' && req.url === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          device: 'cuda',
          gpu: M12_SELF_HOSTED_GPU,
          model: M12_SELF_HOSTED_MODEL,
        });
        return;
      }

      if (req.method === 'POST' && req.url === '/generate') {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockSelfHostedGenerateBody;
        const prompt = parsed.prompt === undefined ? null : parsed.prompt;
        const imageDataUrl = parsed.imageDataUrl === undefined ? null : parsed.imageDataUrl;
        this.selfHostedRequests.push({ authorization, prompt, imageDataUrl });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(this.stlBox);
        return;
      }

      if (req.method === 'GET' && req.url === '/openapi/v2/text-to-3d?page_size=1') {
        if (authorization !== expectedMeshyAuth) {
          sendJson(res, 401, { message: 'Unauthorized Meshy API key' });
          return;
        }
        this.meshyTestCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }

      if (req.method === 'POST' && req.url === '/openapi/v2/text-to-3d') {
        if (authorization !== expectedMeshyAuth) {
          sendJson(res, 401, { message: 'Unauthorized Meshy API key' });
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockMeshyCreateBody;
        this.meshyCreatePrompts.push(parsed.prompt === undefined ? '' : parsed.prompt);
        sendJson(res, 200, { result: M12_MESHY_TASK_ID });
        return;
      }

      if (req.method === 'GET' && req.url === `/openapi/v2/text-to-3d/${M12_MESHY_TASK_ID}`) {
        if (authorization !== expectedMeshyAuth) {
          sendJson(res, 401, { message: 'Unauthorized Meshy API key' });
          return;
        }
        this.meshyPollCount += 1;
        sendJson(res, 200, {
          status: 'SUCCEEDED',
          model_urls: {
            glb: `${this.baseUrl()}/downloads/mesh.glb`,
          },
        });
        return;
      }

      if (req.method === 'GET' && req.url === '/downloads/mesh.glb') {
        this.meshyDownloadCount += 1;
        this.meshyDownloadAuthorizations.push(authorization);
        if (authorization !== null) {
          sendJson(res, 403, { message: 'Authorization header must not be forwarded to model download URL' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
        res.end(this.glbBox);
        return;
      }

      sendJson(res, 404, {
        error: { message: `Unexpected mock mesh route ${String(req.method)} ${String(req.url)}` },
      });
    });
  }
}

function attachPageMonitors(page: Page, tracker: FailureTracker, label: string): void {
  page.on('pageerror', (error: Error) => {
    tracker.record(`[${label}] Uncaught pageerror: ${error.message}`);
  });
  page.on('console', (message: ConsoleMessage) => {
    // 4xx resource logs are expected (e.g. 401 from /api/auth/me while logged
    // out, a deliberate wrong-password login); every other error is a bug.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      tracker.record(`[${label}] Console error: ${message.text()}`);
    }
  });
  page.on('response', (response: Response) => {
    const url = response.url();
    const status = response.status();
    if (url.includes('/api/') && status >= 500) {
      tracker.record(`[${label}] Unexpected ${status} API response from ${url}`);
    }
  });
}

function extractProjectIdFromUrl(urlString: string): number {
  const parsed = new URL(urlString);
  const match = /^\/projects\/(\d+)$/.exec(parsed.pathname);
  if (match === null) {
    throw new Error(`Expected /projects/:projectId URL, got ${urlString}`);
  }
  return Number(match[1]);
}

function verifyPngBytes(bytes: Buffer, label: string): void {
  assert.ok(bytes.length > PNG_MAGIC_BYTES.length, `${label} PNG body must not be empty`);
  for (const [index, expectedByte] of PNG_MAGIC_BYTES.entries()) {
    assert.equal(bytes[index], expectedByte, `${label} PNG header mismatch at byte ${index}`);
  }
}

function verifyJpegBytes(bytes: Buffer, label: string): void {
  assert.ok(bytes.length > JPEG_MAGIC_BYTES.length, `${label} JPEG body must not be empty`);
  for (const [index, expectedByte] of JPEG_MAGIC_BYTES.entries()) {
    assert.equal(bytes[index], expectedByte, `${label} JPEG header mismatch at byte ${index}`);
  }
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

function expectedLithophaneDimensions(): string {
  const depthMm = (LITHOPHANE_WIDTH_MM * (UPLOAD_HEIGHT_PX - 1)) / (UPLOAD_WIDTH_PX - 1);
  return `${formatMm(LITHOPHANE_WIDTH_MM)} × ${formatMm(depthMm)} × ${formatMm(LITHOPHANE_MAX_THICKNESS_MM)} mm`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForVisibleText(locator: Locator, expectedText: string, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text !== null && text.includes(expectedText)) {
      return;
    }
    await sleep(100);
  }
  const finalText = await locator.textContent();
  throw new Error(`Timed out waiting for "${expectedText}" in element text "${String(finalText)}"`);
}

async function waitForTextMatch(locator: Locator, pattern: RegExp, timeoutMs: number): Promise<string> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text !== null && pattern.test(text.trim())) {
      return text.trim();
    }
    await sleep(100);
  }
  const finalText = await locator.textContent();
  throw new Error(`Timed out waiting for ${String(pattern)} in element text "${String(finalText)}"`);
}

async function waitForEnabledState(locator: Locator, enabled: boolean, timeoutMs: number): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await locator.isEnabled()) === enabled) {
      return;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for control to become ${enabled ? 'enabled' : 'disabled'}`);
}

async function assertAbsent(locator: Locator, message: string): Promise<void> {
  assert.equal(await locator.count(), 0, message);
}

async function pressRepeatedly(locator: Locator, key: string, count: number): Promise<void> {
  let remaining = count;
  while (remaining > 0) {
    await locator.press(key);
    remaining -= 1;
  }
}

// Waits for the preview to show dimensions matching `pattern` for the active
// version and fails fast on an OpenSCAD compile error.
async function waitForDimensionsMatch(page: Page, pattern: RegExp): Promise<string> {
  const dimensions = page.locator('.model-preview-dimensions');
  const compileError = page.locator('.model-preview-error');
  await dimensions.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  let lastText = '';
  while (Date.now() < deadline) {
    if ((await compileError.count()) > 0) {
      throw new Error(`3D preview error while waiting for ${String(pattern)}: ${String(await compileError.first().textContent())}`);
    }
    const text = await dimensions.textContent();
    lastText = text === null ? '' : text.replace(/\s+/g, ' ').trim();
    if (pattern.test(lastText)) {
      return lastText;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for 3D dimensions matching ${String(pattern)}, last saw "${lastText}"`);
}

// Waits for the preview to show exactly `expected` for the active version (no
// "(previous version)" suffix) and fails fast on an OpenSCAD compile error.
async function waitForDimensions(page: Page, expected: string): Promise<void> {
  const dimensions = page.locator('.model-preview-dimensions');
  const compileError = page.locator('.model-preview-error');
  await dimensions.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  let lastText = '';
  while (Date.now() < deadline) {
    if ((await compileError.count()) > 0) {
      throw new Error(`3D preview error while waiting for ${expected}: ${String(await compileError.first().textContent())}`);
    }
    const text = await dimensions.textContent();
    lastText = text === null ? '' : text.replace(/\s+/g, ' ').trim();
    if (lastText === expected) {
      return;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for 3D dimensions "${expected}", last saw "${lastText}"`);
}

async function waitForImageLoaded(image: Locator, label: string): Promise<void> {
  await image.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const naturalWidth = await image.evaluate(async (element: HTMLImageElement) => {
    if (!element.complete) {
      await new Promise((resolve) => {
        element.addEventListener('load', resolve, { once: true });
        element.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 10000);
      });
    }
    return element.naturalWidth;
  });
  assert.ok(naturalWidth > 0, `${label} image failed to load`);
}

async function fetchAndVerifyPng(page: Page, baseUrl: string, src: string, label: string): Promise<void> {
  const response = await page.request.get(`${baseUrl}${src}`);
  assert.equal(response.status(), 200, `Expected 200 from GET ${src}`);
  const contentType = response.headers()['content-type'];
  assert.ok(
    contentType !== undefined && contentType.includes('image/png'),
    `Expected image/png content-type for ${label}, got ${String(contentType)}`,
  );
  verifyPngBytes(await response.body(), label);
}

function versionItem(page: Page, versionNumber: number): Locator {
  return page.locator('li.version-item').filter({
    has: page.locator('.version-number', { hasText: new RegExp(`^v${versionNumber}$`) }),
  });
}

async function verifyVersionEntry(page: Page, versionNumber: number, sourceLabel: string, isLatest: boolean): Promise<void> {
  const item = versionItem(page, versionNumber);
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await item.locator('.version-source').textContent(), sourceLabel, `v${versionNumber} source label`);
  assert.equal(await item.locator('.version-latest-badge').count(), isLatest ? 1 : 0, `v${versionNumber} Latest badge`);
}

async function verifyVersionThumbnail(page: Page, baseUrl: string, versionNumber: number): Promise<void> {
  const thumb = page.locator(`img.timeline-thumb-img[alt="Version ${versionNumber} preview"]`);
  await thumb.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
  const src = await thumb.getAttribute('src');
  assert.ok(src !== null && /^\/api\/versions\/\d+\/thumbnail$/.test(src), `Unexpected thumbnail src: ${String(src)}`);
  await waitForImageLoaded(thumb, `Version ${versionNumber} thumbnail`);
  await fetchAndVerifyPng(page, baseUrl, src, `Version ${versionNumber} thumbnail`);
}

function verifyBinaryStlBytes(
  bytes: Buffer,
  label: string,
): { byteLength: number; triangleCount: number } {
  assert.ok(bytes.length >= 84, `${label}: binary STL must contain an 80-byte header and triangle count`);
  const triangleCount = bytes.readUInt32LE(80);
  assert.ok(triangleCount > 0, `${label}: binary STL must contain triangles`);
  assert.equal(bytes.length, 84 + triangleCount * 50, `${label}: binary STL size must match its triangle count`);
  return { byteLength: bytes.length, triangleCount };
}

async function downloadAndVerifyStl(page: Page): Promise<{ byteLength: number; triangleCount: number }> {
  const downloadButton = page.locator('.model-preview').getByRole('button', { name: 'Download STL' });
  await waitForEnabledState(downloadButton, true, STEP_TIMEOUT_MS);
  const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
  await downloadButton.click();
  const download = await downloadPromise;
  assert.ok(download.suggestedFilename().endsWith('.stl'), `Unexpected STL filename ${download.suggestedFilename()}`);
  const bytes = await readFile(await download.path());
  return verifyBinaryStlBytes(bytes, 'Downloaded STL');
}

async function downloadAndVerifyObj(
  page: Page,
): Promise<{ byteLength: number; vertexCount: number; faceCount: number }> {
  const exportGroup = page.locator('.model-preview-export-group');
  const objButton = exportGroup.getByRole('button', { name: 'OBJ', exact: true });
  await waitForEnabledState(objButton, true, STEP_TIMEOUT_MS);
  const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
  await objButton.click();
  const download = await downloadPromise;
  assert.ok(
    download.suggestedFilename().endsWith('.obj'),
    `Unexpected OBJ filename ${download.suggestedFilename()}`,
  );
  const bytes = await readFile(await download.path());
  assert.ok(bytes.length > 100, `Downloaded OBJ must exceed 100 bytes, got ${bytes.length}`);
  const text = bytes.toString('utf8');
  let vertexCount = 0;
  let faceCount = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('v ')) {
      vertexCount += 1;
    } else if (line.startsWith('f ')) {
      faceCount += 1;
    }
  }
  assert.ok(vertexCount > 0, 'Downloaded OBJ must contain vertex ("v ") lines');
  assert.ok(faceCount > 0, 'Downloaded OBJ must contain face ("f ") lines');
  return { byteLength: bytes.length, vertexCount, faceCount };
}

async function downloadAndVerifyGlb(
  page: Page,
): Promise<{ byteLength: number; version: number }> {
  const exportGroup = page.locator('.model-preview-export-group');
  const glbButton = exportGroup.getByRole('button', { name: 'GLB', exact: true });
  await waitForEnabledState(glbButton, true, STEP_TIMEOUT_MS);
  const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
  await glbButton.click();
  const download = await downloadPromise;
  assert.ok(
    download.suggestedFilename().endsWith('.glb'),
    `Unexpected GLB filename ${download.suggestedFilename()}`,
  );
  const bytes = await readFile(await download.path());
  assert.ok(bytes.length >= 12, `Downloaded GLB must contain a 12-byte header, got ${bytes.length}`);
  const magic = bytes.readUInt32LE(0);
  const version = bytes.readUInt32LE(4);
  const declaredLength = bytes.readUInt32LE(8);
  assert.equal(magic, GLB_MAGIC, `Expected GLB magic 0x${GLB_MAGIC.toString(16)}, got 0x${magic.toString(16)}`);
  assert.equal(version, GLB_VERSION, `Expected GLB version ${GLB_VERSION}, got ${version}`);
  assert.equal(declaredLength, bytes.length, 'GLB header byteLength must match downloaded file size');
  return { byteLength: bytes.length, version };
}

async function downloadAndVerifyThreeMf(page: Page): Promise<{ byteLength: number }> {
  const exportGroup = page.locator('.model-preview-export-group');
  const threeMfButton = exportGroup.getByRole('button', { name: '3MF', exact: true });
  await waitForEnabledState(threeMfButton, true, STEP_TIMEOUT_MS);
  const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
  await threeMfButton.click();
  const download = await downloadPromise;
  assert.ok(
    download.suggestedFilename().endsWith('.3mf'),
    `Unexpected 3MF filename ${download.suggestedFilename()}`,
  );
  const bytes = await readFile(await download.path());
  assert.ok(bytes.length > 100, `Downloaded 3MF must exceed 100 bytes, got ${bytes.length}`);
  for (const [index, expectedByte] of ZIP_MAGIC_BYTES.entries()) {
    assert.equal(bytes[index], expectedByte, `3MF ZIP header mismatch at byte ${index}`);
  }
  return { byteLength: bytes.length };
}

async function saveCodeInEditor(page: Page, scadCode: string, verifySnippet: string): Promise<void> {
  const saveButton = page.getByRole('button', { name: 'Save as version' });
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(scadCode);
  await waitForVisibleText(page.locator('.cm-content'), verifySnippet, STEP_TIMEOUT_MS);
  await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
  await saveButton.click();
}

async function readDocumentTheme(page: Page): Promise<string | undefined> {
  return await page.evaluate(() => document.documentElement.dataset.theme);
}

async function fetchAndVerifyBinaryStl(
  page: Page,
  baseUrl: string,
  href: string,
  label: string,
): Promise<{ byteLength: number; triangleCount: number }> {
  const response = await page.request.get(`${baseUrl}${href}`);
  assert.equal(response.status(), 200, `Expected 200 from GET ${href}`);
  const contentType = response.headers()['content-type'];
  assert.ok(
    contentType !== undefined && contentType.includes('application/octet-stream'),
    `Expected application/octet-stream content-type for ${label}, got ${String(contentType)}`,
  );
  return verifyBinaryStlBytes(await response.body(), label);
}

async function saveScreenshot(page: Page, filename: string): Promise<void> {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, filename),
    fullPage: true,
  });
}

function cadItem(page: Page, filename: string): Locator {
  return page.locator('li.cad-item').filter({
    has: page.locator('.cad-filename', { hasText: new RegExp(`^${filename.replace(/\./g, '\\.')}$`) }),
  });
}

function extractImportedStlId(scadCode: string): number {
  const match = /import\("cad_([1-9]\d*)\.stl"\)/.exec(scadCode);
  if (match === null) {
    throw new Error(`Expected import("cad_<id>.stl") in OpenSCAD code, got:\n${scadCode}`);
  }
  return Number(match[1]);
}

async function createContrastPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate((size: { width: number; height: number }) => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('2D canvas is unavailable');
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size.width, size.height);
    context.fillStyle = '#000000';
    context.fillRect(10, 10, 60, size.height - 20);
    context.beginPath();
    context.arc(size.width - 45, size.height / 2, 30, 0, Math.PI * 2);
    context.fill();
    return canvas.toDataURL('image/png');
  }, { width: UPLOAD_WIDTH_PX, height: UPLOAD_HEIGHT_PX });
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  verifyPngBytes(bytes, 'Generated upload');
  return bytes;
}

async function signUpUser(page: Page, baseUrl: string, username: string): Promise<void> {
  await page.goto(`${baseUrl}/signup`, { waitUntil: 'domcontentloaded' });
  await page.locator('#signup-username').fill(username);
  await page.locator('#signup-password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign Up' }).click();
  await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await waitForVisibleText(page.locator('.navbar-username'), username, STEP_TIMEOUT_MS);
}

async function openOwnProjectFromDashboard(page: Page, baseUrl: string, projectId: number): Promise<void> {
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
  await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
  await page.locator('a.project-card-link', { hasText: PROJECT_TITLE }).click();
  await page.waitForURL(`${baseUrl}/projects/${projectId}`, { timeout: STEP_TIMEOUT_MS });
  await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

function imageItem(page: Page, filename: string): Locator {
  return page.locator('li.image-item').filter({
    has: page.locator('.image-filename', { hasText: new RegExp(`^${filename.replace(/\./g, '\\.')}$`) }),
  });
}

async function startExpressServer(app: ReturnType<typeof createTestApp>): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(app);
  const port = await listenOnEphemeralPort(server);
  return { server, port };
}

async function startViteServer(apiPort: number): Promise<{ viteServer: ViteDevServer; baseUrl: string }> {
  const viteServer = await createServer({
    configFile: path.resolve(process.cwd(), 'vite.config.ts'),
    logLevel: 'warn',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
      proxy: {
        '/api': `http://127.0.0.1:${apiPort}`,
      },
    },
  });
  await viteServer.listen();
  const httpServer = viteServer.httpServer;
  if (httpServer === null) {
    throw new Error('Vite dev server did not expose an HTTP server');
  }
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to obtain ephemeral Vite server port');
  }
  return { viteServer, baseUrl: `http://127.0.0.1:${address.port}` };
}

// Journey 1: sign up, dashboard, log out (redirect to /login), log back in.
async function runAuthJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Auth: sign up alice_e2e & see empty dashboard', async () => {
    await signUpUser(page, baseUrl, 'alice_e2e');
    await page.getByRole('heading', { name: 'No projects yet' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  });

  await tracker.run('Auth: log out redirects to /login and guards /', async () => {
    await page.getByRole('button', { name: 'Log Out' }).click();
    await page.waitForURL(`${baseUrl}/login`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.locator('.navbar-username'), 'Logged-out navbar must not show a username');
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(`${baseUrl}/login`, { timeout: STEP_TIMEOUT_MS });
  });

  await tracker.run('Auth: wrong password rejected, correct password logs in', async () => {
    await page.locator('#login-username').fill('alice_e2e');
    await page.locator('#login-password').fill('wrong-password');
    await page.getByRole('button', { name: 'Log In' }).click();
    await page.locator('.error-banner').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(new URL(page.url()).pathname, '/login', 'Failed login must stay on /login');

    await page.locator('#login-password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Log In' }).click();
    await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.navbar-username'), 'alice_e2e', STEP_TIMEOUT_MS);
  });
}

// Journey 2: create project, starter render + thumbnail, manual CodeMirror
// edit saved as v2, restore v1 as v3 (thumbnail carried over).
async function runVersionJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<number> {
  const projectId = await tracker.run('Project: create "E2E Demo Bracket"', async () => {
    await page.getByLabel('New project title').fill(PROJECT_TITLE);
    await page.getByRole('button', { name: 'New Project' }).click();
    await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'Your project', STEP_TIMEOUT_MS);
    return extractProjectIdFromUrl(page.url());
  });

  await tracker.run('Project: starter 10mm cube renders & auto-thumbnail uploads', async () => {
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionEntry(page, 1, 'Blank', true);
    await verifyVersionThumbnail(page, baseUrl, 1);
  });

  await tracker.run('Project: add description & verify viewer controls + Copy Code', async () => {
    await page.getByRole('button', { name: 'Add description' }).click();
    const descInput = page.getByLabel('Project description', { exact: true });
    await descInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await descInput.fill(PROJECT_DESCRIPTION);
    await page.locator('.project-header-desc-form').getByRole('button', { name: 'Save' }).click();
    await waitForVisibleText(page.locator('.project-header-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await page.getByRole('button', { name: 'Edit description' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const wireframeButton = page.getByRole('button', { name: 'Wireframe' });
    await waitForEnabledState(wireframeButton, true, STEP_TIMEOUT_MS);
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'false', 'Wireframe must start inactive');
    await wireframeButton.click();
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'true', 'Wireframe must toggle active');
    await wireframeButton.click();
    assert.equal(await wireframeButton.getAttribute('aria-pressed'), 'false', 'Wireframe must toggle back off');

    const resetViewButton = page.getByRole('button', { name: 'Reset View' });
    await waitForEnabledState(resetViewButton, true, STEP_TIMEOUT_MS);
    await resetViewButton.click();

    const copyButton = page.locator('button.code-panel-copy');
    await waitForVisibleText(copyButton, 'Copy Code', STEP_TIMEOUT_MS);
    await copyButton.click();
    await waitForVisibleText(copyButton, 'Copied!', STEP_TIMEOUT_MS);
    await assertAbsent(page.locator('.code-panel-copy-error'), 'Copy Code must succeed without clipboard error');
  });

  await tracker.run('Project: edit code in CodeMirror & save as v2', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await waitForEnabledState(saveButton, false, STEP_TIMEOUT_MS);
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(MANUAL_CODE);
    await waitForVisibleText(page.locator('.cm-content'), MANUAL_CODE, STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 2, 'Manual', true);
    await verifyVersionEntry(page, 1, 'Blank', false);
    await waitForDimensions(page, MANUAL_DIMENSIONS);
    await waitForEnabledState(saveButton, false, STEP_TIMEOUT_MS);
    assert.equal(await page.locator('.cm-content').textContent(), MANUAL_CODE, 'Saved code must stay in the editor');
    await downloadAndVerifyStl(page);
    await verifyVersionThumbnail(page, baseUrl, 2);
  });

  await tracker.run('Project: select v1 shows a read-only historical preview', async () => {
    await versionItem(page, 1).locator('.version-item-main').click();
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await page.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.getByRole('button', { name: 'Save as version' }), 'Historical versions must not offer Save as version');
    await waitForEnabledState(page.getByRole('button', { name: 'Generate with AI' }), false, STEP_TIMEOUT_MS);
  });

  await tracker.run('Project: restore v1 creates v3 with starter geometry & thumbnail', async () => {
    await versionItem(page, 1).getByRole('button', { name: 'Restore' }).click();
    await verifyVersionEntry(page, 3, 'Restore', true);
    await verifyVersionEntry(page, 2, 'Manual', false);
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await page.getByRole('button', { name: 'Save as version' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cm-content'), 'cube(', STEP_TIMEOUT_MS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 3);
  });

  return projectId;
}

// Journey 3: upload a generated PNG, edit it non-destructively in the canvas
// editor, then turn the derived PNG into a WASM-rendered lithophane.
async function runImageJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Images: upload high-contrast PNG', async () => {
    const pngBytes = await createContrastPng(page);
    await page.locator('input.image-panel-file-input').setInputFiles({
      name: UPLOAD_FILENAME,
      mimeType: 'image/png',
      buffer: pngBytes,
    });
    const uploaded = imageItem(page, UPLOAD_FILENAME);
    await uploaded.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(uploaded.locator('.image-dimensions'), `${UPLOAD_WIDTH_PX} × ${UPLOAD_HEIGHT_PX}`, STEP_TIMEOUT_MS);
    await waitForImageLoaded(uploaded.locator('img.image-thumb'), 'Uploaded image');
    const src = await uploaded.locator('img.image-thumb').getAttribute('src');
    assert.ok(src !== null, 'Uploaded image must have a src');
    await fetchAndVerifyPng(page, baseUrl, src, 'Uploaded image');
  });

  await tracker.run('Images: Bg Remove, Draw, Eraser, brightness & grayscale saved as derived PNG', async () => {
    await imageItem(page, UPLOAD_FILENAME).getByRole('button', { name: 'Edit' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Image' });
    await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    const canvas = dialog.locator('canvas.image-editor-canvas');
    await canvas.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const brightness = dialog.getByRole('slider', { name: /Brightness/ });
    await brightness.focus();
    await pressRepeatedly(brightness, 'ArrowRight', 20);
    await waitForVisibleText(dialog.locator('label.field', { hasText: 'Brightness' }).locator('.image-editor-readout'), '20', STEP_TIMEOUT_MS);
    await dialog.getByLabel('Grayscale').check();

    const undoButton = dialog.getByRole('button', { name: 'Undo' });
    await waitForEnabledState(undoButton, false, STEP_TIMEOUT_MS);
    const box = await canvas.boundingBox();
    assert.ok(box !== null && box.width > 0 && box.height > 0, 'Editor canvas must have a visible size');

    // Magic-wand background removal: adjust tolerance, click white background, verify Undo restores state.
    await dialog.getByRole('button', { name: 'Bg Remove' }).click();
    const tolerance = dialog.getByRole('slider', { name: /Tolerance/ });
    await tolerance.focus();
    await pressRepeatedly(tolerance, 'ArrowRight', 10);
    await waitForVisibleText(dialog.locator('label.field', { hasText: 'Tolerance' }).locator('.image-editor-readout'), '42', STEP_TIMEOUT_MS);
    await page.mouse.click(box.x + box.width * 0.03, box.y + box.height * 0.03);
    await waitForEnabledState(undoButton, true, STEP_TIMEOUT_MS);
    await undoButton.click();
    await waitForEnabledState(undoButton, false, STEP_TIMEOUT_MS);

    // Draw brush: toggle White & Black swatches, then drag a stroke across the canvas.
    await dialog.getByRole('button', { name: 'Draw' }).click();
    const whiteSwatch = dialog.getByRole('button', { name: 'White' });
    const blackSwatch = dialog.getByRole('button', { name: 'Black' });
    await whiteSwatch.click();
    assert.equal(await whiteSwatch.getAttribute('aria-pressed'), 'true', 'White draw swatch must activate');
    await blackSwatch.click();
    assert.equal(await blackSwatch.getAttribute('aria-pressed'), 'true', 'Black draw swatch must activate');
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.72, box.y + box.height * 0.25, { steps: 6 });
    await page.mouse.up();
    await waitForEnabledState(undoButton, true, STEP_TIMEOUT_MS);

    // Eraser brush: switch back to Eraser and drag an erase stroke before saving.
    await dialog.getByRole('button', { name: 'Eraser' }).click();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.5, { steps: 8 });
    await page.mouse.up();
    await waitForEnabledState(undoButton, true, STEP_TIMEOUT_MS);

    await dialog.getByRole('button', { name: 'Save as new image' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    const edited = imageItem(page, EDITED_FILENAME);
    await edited.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await edited.locator('.image-derived-badge').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForImageLoaded(edited.locator('img.image-thumb'), 'Edited image');
    assert.equal(await imageItem(page, UPLOAD_FILENAME).count(), 1, 'Original image must be kept (non-destructive edit)');
  });

  await tracker.run('Images: 40mm lithophane compiles surface() in WASM & renders', async () => {
    await imageItem(page, EDITED_FILENAME).getByRole('button', { name: 'Lithophane' }).click();
    const dialog = page.getByRole('dialog', { name: 'Generate Lithophane' });
    await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await dialog.getByLabel('Width (mm)', { exact: true }).fill(String(LITHOPHANE_WIDTH_MM));
    await waitForVisibleText(dialog.locator('.lithophane-estimate'), `Estimated footprint: ${LITHOPHANE_WIDTH_MM} ×`, STEP_TIMEOUT_MS);
    await dialog.getByRole('button', { name: 'Generate Lithophane' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await verifyVersionEntry(page, 4, 'Lithophane', true);
    await waitForVisibleText(versionItem(page, 4).locator('.version-prompt'), `Lithophane from ${EDITED_FILENAME} (${LITHOPHANE_WIDTH_MM}mm)`, STEP_TIMEOUT_MS);
    await imageItem(page, LITHOPHANE_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cm-content'), 'surface(', STEP_TIMEOUT_MS);
    await waitForDimensions(page, expectedLithophaneDimensions());
    await downloadAndVerifyStl(page);
    await verifyVersionThumbnail(page, baseUrl, 4);
  });
}

// Journey 4: AI Settings presets (Venice AI + Gemini), keyed save, dirty-state
// guard, Test Connection against the mock, Remove Key, keyless test, re-save
// keyed, Live Model Picker with Vision badge + filter, and initial AiUsageCard.
async function runSettingsJourney(tracker: FailureTracker, page: Page, baseUrl: string, llm: MockLlmServer): Promise<void> {
  const llmCard = page.locator('section.settings-card').first();
  const baseUrlInput = llmCard.locator('#settings-base-url');
  const modelInput = llmCard.locator('#settings-model');
  const apiKeyInput = llmCard.locator('#settings-api-key');
  const saveButton = llmCard.getByRole('button', { name: 'Save Settings' });
  const testButton = llmCard.getByRole('button', { name: 'Test Connection' });
  const loadModelsButton = llmCard.getByRole('button', { name: 'Load Available Models' });
  const statusNote = llmCard.locator('p.action-note');
  const keyBadge = llmCard.locator('.key-badge');
  const presetNote = llmCard.locator('.preset-note');
  const testHint = llmCard.locator('.test-hint');

  await tracker.run('Settings: Venice AI & Gemini presets show hints, Test & Load Models disabled while unsaved', async () => {
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.waitForURL(`${baseUrl}/settings`, { timeout: STEP_TIMEOUT_MS });
    await llmCard.getByRole('heading', { name: 'AI Settings' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, false, STEP_TIMEOUT_MS);

    await llmCard.getByRole('button', { name: 'Venice AI' }).click();
    assert.equal(await baseUrlInput.inputValue(), VENICE_BASE_URL, 'Venice preset must fill the base URL');
    assert.equal(await modelInput.inputValue(), VENICE_MODEL, 'Venice preset must fill the model');
    await waitForVisibleText(presetNote, 'Venice AI uses an OpenAI-compatible API key', STEP_TIMEOUT_MS);
    await waitForVisibleText(presetNote, 'Load Available Models', STEP_TIMEOUT_MS);

    await llmCard.getByRole('button', { name: 'Gemini (Free Key)' }).click();
    assert.equal(await baseUrlInput.inputValue(), GEMINI_BASE_URL, 'Gemini preset must fill the base URL');
    assert.equal(await modelInput.inputValue(), 'gemini-2.5-flash', 'Gemini preset must fill the model');
    await waitForVisibleText(presetNote, 'aistudio.google.com', STEP_TIMEOUT_MS);
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, false, STEP_TIMEOUT_MS);
  });

  await tracker.run('Settings: save mock provider with API key (key masked)', async () => {
    await baseUrlInput.fill(llm.baseUrl());
    await presetNote.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await modelInput.fill(MOCK_MODEL);
    await apiKeyInput.fill(MOCK_API_KEY);
    await saveButton.click();
    await waitForVisibleText(statusNote, 'Settings saved.', STEP_TIMEOUT_MS);
    await waitForVisibleText(keyBadge, 'Saved (ends in ••••9876)', STEP_TIMEOUT_MS);
    assert.equal(await apiKeyInput.inputValue(), '', 'API key input must clear after saving');
    assert.equal(await apiKeyInput.getAttribute('placeholder'), 'Leave blank to keep existing key');

    const summaryResponse = await page.request.get(`${baseUrl}/api/settings/ai`);
    const summaryText = await summaryResponse.text();
    assert.ok(!summaryText.includes(MOCK_API_KEY), 'GET /api/settings/ai must never return the plaintext key');
    const summary: { settings: { hasKey: boolean; keyLast4: string; baseUrl: string } } = JSON.parse(summaryText);
    assert.equal(summary.settings.hasKey, true);
    assert.equal(summary.settings.keyLast4, '9876');
    assert.equal(summary.settings.baseUrl, llm.baseUrl());
  });

  await tracker.run('Settings: model edits keep Load Available Models enabled; URL edits disable both', async () => {
    await modelInput.fill('');
    await testHint.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, true, STEP_TIMEOUT_MS);
    await modelInput.fill(MOCK_MODEL);
    await testHint.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, true, STEP_TIMEOUT_MS);

    await baseUrlInput.fill(`${llm.baseUrl()}/changed`);
    await testHint.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, false, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, false, STEP_TIMEOUT_MS);
    await baseUrlInput.fill(llm.baseUrl());
    await testHint.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
    await waitForEnabledState(loadModelsButton, true, STEP_TIMEOUT_MS);
  });

  await tracker.run('Settings: Test Connection reaches mock with Bearer key', async () => {
    llm.takeRequests();
    await testButton.click();
    await waitForTextMatch(statusNote, new RegExp(`^Connected to ${MOCK_MODEL} in \\d+ ms\\.$`), STEP_TIMEOUT_MS);
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Test Connection must send exactly one LLM request');
    assert.equal(requests[0].authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(requests[0].body.model, MOCK_MODEL);
    assert.equal(requests[0].body.max_tokens, 16);
  });

  await tracker.run('Settings: Remove Key (confirm) then keyless Test Connection', async () => {
    page.once('dialog', (dialog) => {
      assert.ok(dialog.message().includes('Remove the stored API key'), `Unexpected dialog: ${dialog.message()}`);
      void dialog.accept();
    });
    await llmCard.getByRole('button', { name: 'Remove Key' }).click();
    await waitForVisibleText(statusNote, 'API key removed.', STEP_TIMEOUT_MS);
    await keyBadge.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
    await testButton.click();
    await waitForTextMatch(statusNote, new RegExp(`^Connected to ${MOCK_MODEL} in \\d+ ms\\.$`), STEP_TIMEOUT_MS);
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Keyless Test Connection must send exactly one LLM request');
    assert.equal(requests[0].authorization, null, 'Keyless requests must not send an Authorization header');
  });

  await tracker.run('Settings: re-save key, load live model picker with Vision badge & verify initial AiUsageCard', async () => {
    await apiKeyInput.fill(MOCK_API_KEY);
    await saveButton.click();
    await waitForVisibleText(keyBadge, 'Saved (ends in ••••9876)', STEP_TIMEOUT_MS);
    assert.equal(await apiKeyInput.inputValue(), '', 'API key input must clear after re-saving');

    // Verify AiUsageCard renders with empty initial state before AI generations.
    const usageCard = page.locator('section.usage-card');
    await usageCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(usageCard.locator('.usage-title'), 'Usage & Token History', STEP_TIMEOUT_MS);
    await waitForVisibleText(usageCard.locator('.usage-empty'), 'No AI generation requests logged yet.', STEP_TIMEOUT_MS);

    // Load models from mock GET /v1/models and verify Vision badge + filter + selection.
    llm.takeModelsRequestCount();
    await waitForEnabledState(loadModelsButton, true, STEP_TIMEOUT_MS);
    await loadModelsButton.click();
    await waitForVisibleText(llmCard.locator('.model-picker-head .field-label'), 'Available Models (2)', STEP_TIMEOUT_MS);
    assert.equal(llm.takeModelsRequestCount(), 1, 'Load Available Models must call GET /v1/models once');

    const visionOption = llmCard.locator('button.model-picker-item', { hasText: PICKER_VISION_MODEL_NAME });
    const textOnlyOption = llmCard.locator('button.model-picker-item', { hasText: PICKER_TEXT_MODEL_NAME });
    await visionOption.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await textOnlyOption.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(visionOption.locator('.model-vision-badge'), 'Vision', STEP_TIMEOUT_MS);
    await assertAbsent(textOnlyOption.locator('.model-vision-badge'), 'Text-only model must not show Vision badge');

    const filterInput = llmCard.getByLabel('Filter models', { exact: true });
    await filterInput.fill('Vision');
    await waitForVisibleText(llmCard.locator('.model-picker-head .field-label'), 'Available Models (1)', STEP_TIMEOUT_MS);
    await assertAbsent(textOnlyOption, 'Filter must hide non-matching models');

    await visionOption.click();
    assert.equal(await modelInput.inputValue(), PICKER_VISION_MODEL_ID, 'Selecting a model from picker must fill the Model input');
    assert.equal(await visionOption.getAttribute('aria-pressed'), 'true', 'Selected model item must be pressed');

    await filterInput.fill('');
    await waitForVisibleText(llmCard.locator('.model-picker-head .field-label'), 'Available Models (2)', STEP_TIMEOUT_MS);
    await saveButton.click();
    await waitForVisibleText(statusNote, 'Settings saved.', STEP_TIMEOUT_MS);
  });
}

// Journey 5: multimodal AI generation through PromptPanel with a reference image.
async function runAiJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  llm: MockLlmServer,
  projectId: number,
): Promise<void> {
  await tracker.run('AI: generate cylinder from prompt + reference image', async () => {
    await openOwnProjectFromDashboard(page, baseUrl, projectId);
    await waitForDimensions(page, expectedLithophaneDimensions());

    const promptPanel = page.locator('.prompt-panel');
    await promptPanel.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await promptPanel.getByLabel(`Attachment role for ${UPLOAD_FILENAME}`, { exact: true }).selectOption('reference');
    await waitForVisibleText(promptPanel.locator('.prompt-caps'), 'Reference 1/6 · Geometry 0/10', STEP_TIMEOUT_MS);
    await page.locator('#prompt-textarea').fill(AI_PROMPT);
    llm.takeRequests();
    await promptPanel.getByRole('button', { name: 'Generate with AI' }).click();

    await verifyVersionEntry(page, 5, 'AI', true);
    await waitForVisibleText(versionItem(page, 5).locator('.version-prompt'), AI_PROMPT, STEP_TIMEOUT_MS);
    await waitForDimensions(page, AI_DIMENSIONS);
    await waitForVisibleText(page.locator('.cm-content'), 'cylinder(h = height, r = radius, $fn = 64);', STEP_TIMEOUT_MS);
    assert.equal(await page.locator('#prompt-textarea').inputValue(), '', 'Prompt must clear after a successful generation');
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 5);
  });

  await tracker.run('AI: mock received multimodal request with image_url data URL', async () => {
    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'AI generation must send exactly one LLM request');
    const request = requests[0];
    assert.equal(request.authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(request.body.model, PICKER_VISION_MODEL_ID);
    assert.equal(request.body.messages.length, 2);
    assert.equal(request.body.messages[0].role, 'system');
    const userContent = request.body.messages[1].content;
    assert.ok(Array.isArray(userContent), 'Reference images must produce multimodal content parts');
    let promptText = '';
    const imageUrls: string[] = [];
    for (const part of userContent) {
      if (part.type === 'text' && part.text !== undefined) {
        promptText = part.text;
      }
      if (part.type === 'image_url' && part.image_url !== undefined) {
        imageUrls.push(part.image_url.url);
      }
    }
    assert.ok(promptText.includes(`User request:\n${AI_PROMPT}`), 'User text must carry the trimmed prompt');
    assert.ok(promptText.includes('surface('), 'User text must carry the current (lithophane) OpenSCAD code');
    assert.equal(imageUrls.length, 1, 'Exactly one reference image must be attached');
    const dataUrlPrefix = 'data:image/png;base64,';
    assert.ok(imageUrls[0].startsWith(dataUrlPrefix), `Unexpected reference image URL prefix: ${imageUrls[0].slice(0, 40)}`);
    verifyPngBytes(Buffer.from(imageUrls[0].slice(dataUrlPrefix.length), 'base64'), 'Reference image data URL');
  });

  await tracker.run('AI: 1-click "Fix with AI" repairs broken OpenSCAD syntax', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(BROKEN_SCAD);
    await waitForVisibleText(page.locator('.cm-content'), BROKEN_SCAD, STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 6, 'Manual', true);
    const compileError = page.locator('.model-preview-error');
    await compileError.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
    await waitForVisibleText(compileError.locator('.model-preview-error-title'), 'OpenSCAD compile error', STEP_TIMEOUT_MS);
    const stderrText = await compileError.locator('.model-preview-stderr').textContent();
    assert.ok(stderrText !== null && stderrText.trim().length > 0, 'Compile error must include OpenSCAD stderr output');

    const fixButton = compileError.getByRole('button', { name: 'Fix with AI' });
    await waitForEnabledState(fixButton, true, STEP_TIMEOUT_MS);
    llm.takeRequests();
    await fixButton.click();

    await verifyVersionEntry(page, 7, 'AI', true);
    await compileError.waitFor({ state: 'hidden', timeout: RENDER_TIMEOUT_MS });
    await waitForDimensions(page, FIXED_DIMENSIONS);
    await waitForVisibleText(page.locator('.cm-content'), FIXED_SCAD, STEP_TIMEOUT_MS);
    await waitForEnabledState(page.getByRole('button', { name: 'Download STL' }), true, STEP_TIMEOUT_MS);
    await verifyVersionThumbnail(page, baseUrl, 7);

    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Fix with AI must send exactly one LLM request');
    const request = requests[0];
    assert.equal(request.authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(request.body.model, PICKER_VISION_MODEL_ID);
    const userText = extractUserMessageText(request.body.messages);
    assert.ok(userText.includes('OpenSCAD compile error'), 'Fix prompt must mention the OpenSCAD compile error');
    assert.ok(userText.includes(BROKEN_SCAD), 'Fix prompt must carry the broken OpenSCAD code');
  });
}

// Journey 6: CAD upload, OBJ -> STL direct conversion & download, STEP B-Rep
// triangulation via occt-import-js Web Worker, SVG 2D extrusion, and AI
// Manifold CSG edit against an attached CAD asset.
async function runCadJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  llm: MockLlmServer,
): Promise<{ objCadAssetId: number }> {
  const cadTab = page.getByRole('tab', { name: /CAD Files/ });
  const fileInput = page.locator('input.cad-file-input');
  const stagedCard = page.locator('section.cad-staged-card');

  await tracker.run('CAD: switch to CAD Files tab & verify dropzone', async () => {
    await cadTab.click();
    assert.equal(await cadTab.getAttribute('aria-selected'), 'true', 'CAD Files tab must become selected');
    await page.locator('.cad-dropzone').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'STEP', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'OBJ', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cad-formats-hint'), 'SVG', STEP_TIMEOUT_MS);
  });

  const objCadAssetId = await tracker.run(
    'CAD: convert .obj to binary STL, download staged STL, and import into model',
    async () => {
      await fileInput.setInputFiles({
        name: OBJ_FILENAME,
        mimeType: 'text/plain',
        buffer: Buffer.from(OBJ_BOX_20X15X10, 'utf8'),
      });
      await stagedCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'OBJ → STL', STEP_TIMEOUT_MS);
      await waitForVisibleText(stagedCard.locator('.cad-metrics'), '20 × 15 × 10 mm', STEP_TIMEOUT_MS);
      await waitForVisibleText(stagedCard.locator('.cad-metrics'), '12 tris', STEP_TIMEOUT_MS);

      await saveScreenshot(page, 'm7-cad-staged-desktop.png');

      const stagedDownloadButton = stagedCard.getByRole('button', { name: 'Download STL' });
      await waitForEnabledState(stagedDownloadButton, true, STEP_TIMEOUT_MS);
      const downloadPromise = page.waitForEvent('download', { timeout: STEP_TIMEOUT_MS });
      await stagedDownloadButton.click();
      const download = await downloadPromise;
      assert.equal(download.suggestedFilename(), 'box-20x15x10.stl', 'Staged STL download must replace extension');
      const stagedBytes = await readFile(await download.path());
      const stagedStats = verifyBinaryStlBytes(stagedBytes, 'Staged OBJ->STL download');
      assert.equal(stagedStats.byteLength, 684, '12-triangle binary STL must be 684 bytes');
      assert.equal(stagedStats.triangleCount, 12, '12-triangle box must have 12 triangles');

      await stagedCard.getByRole('button', { name: 'Import into Model' }).click();
      await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

      await verifyVersionEntry(page, 8, 'CAD Import', true);
      await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
      const codeText = await page.locator('.cm-content').textContent();
      assert.ok(codeText !== null, 'CodePanel must show imported CAD OpenSCAD code');
      const importedAssetId = extractImportedStlId(codeText);
      await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
      await verifyVersionThumbnail(page, baseUrl, 8);
      return importedAssetId;
    },
  );

  await tracker.run(
    'CAD: triangulate real .step B-Rep via occt-import-js worker & save file only',
    async () => {
      const stepBytes = await readFile(path.resolve(process.cwd(), STEP_FIXTURE_RELATIVE_PATH));
      await fileInput.setInputFiles({
        name: STEP_FILENAME,
        mimeType: 'application/step',
        buffer: stepBytes,
      });
      await stagedCard.waitFor({ state: 'visible', timeout: RENDER_TIMEOUT_MS });
      await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'STEP → STL', STEP_TIMEOUT_MS);
      const metricsText = await waitForTextMatch(
        stagedCard.locator('.cad-metrics'),
        /^([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) × ([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) × ([1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) mm · ([1-9][\d,]*) tris$/,
        STEP_TIMEOUT_MS,
      );
      assert.ok(metricsText.includes('10 × 10 × 10 mm'), `Unexpected STEP box dimensions: ${metricsText}`);

      await stagedCard.getByRole('button', { name: 'Save File Only' }).click();
      await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

      await verifyVersionEntry(page, 8, 'CAD Import', true);
      await waitForVisibleText(cadTab, 'CAD Files (2)', STEP_TIMEOUT_MS);

      const objRow = cadItem(page, OBJ_FILENAME);
      const stepRow = cadItem(page, STEP_FILENAME);
      await objRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await stepRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const objHref = await objRow.locator('a.cad-download-link').getAttribute('href');
      const stepHref = await stepRow.locator('a.cad-download-link').getAttribute('href');
      assert.ok(objHref !== null && /^\/api\/cad-assets\/\d+$/.test(objHref), `Unexpected OBJ asset href: ${String(objHref)}`);
      assert.ok(stepHref !== null && /^\/api\/cad-assets\/\d+$/.test(stepHref), `Unexpected STEP asset href: ${String(stepHref)}`);

      const objStats = await fetchAndVerifyBinaryStl(page, baseUrl, objHref, 'Saved OBJ STL asset');
      assert.equal(objStats.triangleCount, 12);
      const stepStats = await fetchAndVerifyBinaryStl(page, baseUrl, stepHref, 'Saved STEP STL asset');
      assert.ok(stepStats.triangleCount > 0, 'Saved STEP STL asset must contain triangles');
    },
  );

  await tracker.run('CAD: upload .svg 2D vector, verify extrude/DPI controls & render extruded solid', async () => {
    await fileInput.setInputFiles({
      name: SVG_FILENAME,
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(SVG_SQUARE_20MM, 'utf8'),
    });
    await stagedCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(stagedCard.locator('.cad-format-badge'), 'SVG', STEP_TIMEOUT_MS);

    const extrudeInput = stagedCard.getByLabel('Extrude height (mm)', { exact: true });
    const dpiInput = stagedCard.getByLabel('DPI', { exact: true });
    await extrudeInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await dpiInput.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await extrudeInput.inputValue(), '5', 'Default SVG extrude height must be 5 mm');
    assert.equal(await dpiInput.inputValue(), '96', 'Default SVG DPI must be 96');

    await stagedCard.getByRole('button', { name: 'Import into Model' }).click();
    await stagedCard.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    await verifyVersionEntry(page, 9, 'CAD Import', true);
    await waitForVisibleText(page.locator('.cm-content'), 'linear_extrude(height = extrude_height)', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cm-content'), '.svg"', STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_SVG_DIMENSIONS);
    await verifyVersionThumbnail(page, baseUrl, 9);
  });

  await tracker.run('CAD: AI Manifold CSG edit with attached CAD file & desktop visual capture', async () => {
    const promptPanel = page.locator('.prompt-panel');
    const objCheckbox = promptPanel.getByLabel(`Attach CAD file ${OBJ_FILENAME}`, { exact: true });
    await objCheckbox.check();
    await waitForVisibleText(promptPanel.locator('.prompt-caps').last(), 'CAD 1/6', STEP_TIMEOUT_MS);

    await page.locator('#prompt-textarea').fill(CAD_AI_PROMPT);
    llm.takeRequests();
    await promptPanel.getByRole('button', { name: 'Generate with AI' }).click();

    await verifyVersionEntry(page, LATEST_ALICE_VERSION_NUMBER, 'AI', true);
    await waitForVisibleText(
      versionItem(page, LATEST_ALICE_VERSION_NUMBER).locator('.version-prompt'),
      CAD_AI_PROMPT,
      STEP_TIMEOUT_MS,
    );
    await waitForVisibleText(page.locator('.cm-content'), `import("cad_${objCadAssetId}.stl")`, STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.cm-content'), 'difference()', STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    const csgStl = await downloadAndVerifyStl(page);
    assert.ok(
      csgStl.triangleCount > 12,
      `Manifold CSG hole must increase triangle count above 12, got ${csgStl.triangleCount}`,
    );
    await verifyVersionThumbnail(page, baseUrl, LATEST_ALICE_VERSION_NUMBER);

    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'CAD AI CSG edit must send exactly one LLM request');
    const userText = extractUserMessageText(requests[0].body.messages);
    assert.ok(userText.includes(`cad_${objCadAssetId}.stl`), 'AI prompt must include attached cad_<id>.stl filename');
    assert.ok(userText.includes('20x15x10 mm'), `AI prompt must include CAD dimensions, got:\n${userText}`);

    await saveScreenshot(page, 'm7-cad-list-desktop.png');
  });

  return { objCadAssetId };
}

// Journey 7a: publish and find the project (thumbnail + owner) on Explore.
async function runPublishJourney(tracker: FailureTracker, page: Page, baseUrl: string): Promise<void> {
  await tracker.run('Publish: make public & find via Explore search', async () => {
    await page.getByRole('button', { name: 'Make Public' }).click();
    await page.getByRole('button', { name: 'Make Private' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub .visibility-badge'), 'public', STEP_TIMEOUT_MS);

    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const searchInput = page.getByLabel('Search public projects');
    await searchInput.fill('NoSuchProjectXyz');
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByText('No public projects found.').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await searchInput.fill('Bracket');
    await page.getByRole('button', { name: 'Search' }).click();
    const exploreCard = page.locator('article.explore-card', { hasText: PROJECT_TITLE });
    await exploreCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(exploreCard.locator('.explore-card-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await waitForVisibleText(exploreCard, 'by alice_e2e', STEP_TIMEOUT_MS);
    await waitForVisibleText(exploreCard, `v${LATEST_ALICE_VERSION_NUMBER}`, STEP_TIMEOUT_MS);
    const thumb = exploreCard.locator('img.explore-card-thumb-image');
    await waitForImageLoaded(thumb, 'Explore card thumbnail');
    const src = await thumb.getAttribute('src');
    assert.ok(src !== null, 'Explore thumbnail must have a src');
    await fetchAndVerifyPng(page, baseUrl, src, 'Explore card thumbnail');
  });
}

// Journey 7b: second user sees a read-only project, remixes both the lithophane
// version and the CAD CSG version into their own projects.
async function runSecondUserJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  aliceProjectId: number,
  aliceObjCadAssetId: number,
): Promise<{ lithophaneRemixProjectId: number; cadRemixProjectId: number }> {
  await tracker.run('Bob: sign up bob_e2e', async () => {
    await signUpUser(page, baseUrl, 'bob_e2e');
  });

  await tracker.run('Bob: open public project read-only', async () => {
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const projectLink = page.locator('a.explore-card-link', { hasText: PROJECT_TITLE });
    await projectLink.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await projectLink.click();
    await page.waitForURL(`${baseUrl}/projects/${aliceProjectId}`, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'by alice_e2e', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.project-header-desc'), PROJECT_DESCRIPTION, STEP_TIMEOUT_MS);
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    await page.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await imageItem(page, UPLOAD_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await assertAbsent(page.getByRole('button', { name: 'Make Private' }), 'Non-owner must not see Make Private');
    await assertAbsent(page.getByRole('button', { name: 'Make Public' }), 'Non-owner must not see Make Public');
    await assertAbsent(page.getByRole('button', { name: 'Rename' }), 'Non-owner must not see Rename');
    await assertAbsent(page.getByRole('button', { name: 'Edit description' }), 'Non-owner must not see Edit description');
    await assertAbsent(page.getByRole('button', { name: 'Add description' }), 'Non-owner must not see Add description');
    await assertAbsent(page.locator('.prompt-panel'), 'Non-owner must not see PromptPanel');
    await assertAbsent(page.getByRole('button', { name: 'Save as version' }), 'Non-owner must not see Save as version');
    await assertAbsent(page.locator('.image-panel-upload-btn'), 'Non-owner must not see Upload');
    await assertAbsent(page.locator('.image-actions'), 'Non-owner must not see image actions');
    await assertAbsent(page.locator('.version-restore'), 'Non-owner must not see Restore buttons');

    await page.getByRole('tab', { name: /CAD Files/ }).click();
    await cadItem(page, OBJ_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.locator('.cad-dropzone'), 'Non-owner must not see CAD upload dropzone');
    await assertAbsent(page.getByRole('button', { name: 'Use in model' }), 'Non-owner must not see Use in model');
    await page.getByRole('tab', { name: /Images/ }).click();

    await page.getByRole('button', { name: 'Remix' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  });

  const lithophaneRemixProjectId = await tracker.run('Bob: remix the lithophane version', async () => {
    await versionItem(page, 4).locator('.version-item-main').click();
    await waitForDimensions(page, expectedLithophaneDimensions());
    await page.getByRole('button', { name: 'Remix' }).click();
    await page.waitForURL(
      (url: URL) => {
        const match = /^\/projects\/(\d+)$/.exec(url.pathname);
        return match !== null && Number(match[1]) !== aliceProjectId;
      },
      { timeout: STEP_TIMEOUT_MS },
    );
    const newProjectId = extractProjectIdFromUrl(page.url());
    await page.getByRole('heading', { name: `${PROJECT_TITLE} (Remix)` }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(page.locator('.project-header-sub'), 'Your project', STEP_TIMEOUT_MS);
    await waitForVisibleText(page.locator('.project-header-remix'), `Remixed from ${PROJECT_TITLE} by alice_e2e`, STEP_TIMEOUT_MS);
    await verifyVersionEntry(page, 1, 'Remix', true);
    await waitForDimensions(page, expectedLithophaneDimensions());
    await downloadAndVerifyStl(page);
    const copiedImage = page.locator('li.image-item').first();
    await waitForImageLoaded(copiedImage.locator('img.image-thumb'), 'Remix-copied geometry image');
    await page.getByRole('button', { name: 'Save as version' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await page.locator('.prompt-panel').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await verifyVersionThumbnail(page, baseUrl, 1);
    return newProjectId;
  });

  await tracker.run('Bob: Explore shows 1 remix on the original', async () => {
    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const card = page.locator('article.explore-card', { hasText: PROJECT_TITLE }).filter({ hasNotText: '(Remix)' });
    await waitForVisibleText(card.locator('.remix-badge'), '1 remix', STEP_TIMEOUT_MS);
    await assertAbsent(page.locator('article.explore-card', { hasText: '(Remix)' }), 'Private remix must not appear on Explore');
  });

  const cadRemixProjectId = await tracker.run('Bob: remix CAD CSG version preserves & rewrites cad_<id>.stl', async () => {
    const projectLink = page.locator('a.explore-card-link', { hasText: PROJECT_TITLE });
    await projectLink.click();
    await page.waitForURL(`${baseUrl}/projects/${aliceProjectId}`, { timeout: STEP_TIMEOUT_MS });
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);

    await page.getByRole('button', { name: 'Remix' }).click();
    await page.waitForURL(
      (url: URL) => {
        const match = /^\/projects\/(\d+)$/.exec(url.pathname);
        if (match === null) {
          return false;
        }
        const id = Number(match[1]);
        return id !== aliceProjectId && id !== lithophaneRemixProjectId;
      },
      { timeout: STEP_TIMEOUT_MS },
    );
    const newProjectId = extractProjectIdFromUrl(page.url());
    await verifyVersionEntry(page, 1, 'Remix', true);
    await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
    const remixedCode = await page.locator('.cm-content').textContent();
    assert.ok(remixedCode !== null, 'Remixed CAD project must display OpenSCAD code');
    const copiedCadAssetId = extractImportedStlId(remixedCode);
    assert.notEqual(copiedCadAssetId, aliceObjCadAssetId, 'Remixed project must rewrite cad_<id>.stl to a new copied asset ID');

    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    const remixedStl = await downloadAndVerifyStl(page);
    assert.ok(remixedStl.triangleCount > 12, 'Remixed CSG STL must preserve the drilled hole geometry');

    const cadTab = page.getByRole('tab', { name: /CAD Files/ });
    await waitForVisibleText(cadTab, 'CAD Files (1)', STEP_TIMEOUT_MS);
    await cadTab.click();
    const copiedRow = cadItem(page, OBJ_FILENAME);
    await copiedRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(copiedRow.locator('.cad-format-badge'), 'OBJ → STL', STEP_TIMEOUT_MS);
    const copiedHref = await copiedRow.locator('a.cad-download-link').getAttribute('href');
    assert.equal(copiedHref, `/api/cad-assets/${copiedCadAssetId}`, 'Copied CAD download link must point to new asset ID');
    const copiedStats = await fetchAndVerifyBinaryStl(page, baseUrl, copiedHref, 'Remixed copied CAD STL');
    assert.equal(copiedStats.triangleCount, 12);
    await verifyVersionThumbnail(page, baseUrl, 1);

    await page.getByRole('link', { name: 'Explore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/explore`, { timeout: STEP_TIMEOUT_MS });
    const card = page.locator('article.explore-card', { hasText: PROJECT_TITLE }).filter({ hasNotText: '(Remix)' });
    await waitForVisibleText(card.locator('.remix-badge'), '2 remixes', STEP_TIMEOUT_MS);
    return newProjectId;
  });

  return { lithophaneRemixProjectId, cadRemixProjectId };
}

async function auditPageLayout(target: AuditTarget, viewportLabel: string): Promise<void> {
  const report = await target.page.evaluate(async () => {
    const brokenImages: string[] = [];
    const images = Array.from(document.querySelectorAll('img'));
    for (const image of images) {
      image.loading = 'eager';
      if (!image.complete) {
        await new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
          setTimeout(resolve, 10000);
        });
      }
      if (image.isConnected && image.naturalWidth === 0) {
        brokenImages.push(String(image.getAttribute('src')));
      }
    }
    const root = document.documentElement;
    // Name the widest offenders so an overflow failure points at the CSS.
    const overflowingElements: string[] = [];
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      const rect = element.getBoundingClientRect();
      if (rect.right > root.clientWidth + 1 && overflowingElements.length < 6) {
        overflowingElements.push(`${element.tagName.toLowerCase()}.${String(element.getAttribute('class'))} right=${Math.round(rect.right)}`);
      }
    }
    return {
      brokenImages,
      horizontalOverflowPx: root.scrollWidth - root.clientWidth,
      overflowingElements,
    };
  });
  const where = `${target.label} @ ${viewportLabel}`;
  assert.deepEqual(report.brokenImages, [], `Broken images on ${where}`);
  assert.ok(
    report.horizontalOverflowPx <= 1,
    `${where} overflows horizontally by ${report.horizontalOverflowPx}px: ${report.overflowingElements.join(', ')}`,
  );
}

// Journey 8: revisit every screen at desktop and phone widths; monitors stay
// armed for pageerrors, console errors and >=500 responses throughout.
async function runResponsiveAudit(tracker: FailureTracker, baseUrl: string, targets: AuditTarget[]): Promise<void> {
  const viewports = [
    { label: 'desktop 1280×800', size: DESKTOP_VIEWPORT },
    { label: 'narrow 390×844', size: NARROW_VIEWPORT },
  ];
  for (const viewport of viewports) {
    await tracker.run(`Audit: ${viewport.label}`, async () => {
      for (const target of targets) {
        await target.page.setViewportSize(viewport.size);
        await target.page.goto(`${baseUrl}${target.path}`, { waitUntil: 'domcontentloaded' });
        await target.waitUntilReady();
        await auditPageLayout(target, viewport.label);
      }
    });
  }
}

async function captureWebGlDataUrl(page: Page): Promise<string> {
  return await page.locator('.model-preview-canvas-wrap canvas').evaluate(async (element: HTMLCanvasElement) => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
    return element.toDataURL('image/png');
  });
}

async function waitForPrintStats(page: Page): Promise<string> {
  return await waitForTextMatch(
    page.locator('.model-preview-stats'),
    /\d+(?:\.\d+)? cm³ · ~\d+(?:\.\d+)?g PLA · [\d,]+ tris/,
    STEP_TIMEOUT_MS,
  );
}

// Locate solid interior rendered orange mesh pixels (#c86414 / #f97316,
// excluding thin grid lines and light background) on the WebGL canvas.
async function findRenderedMeshPoints(
  webglCanvas: Locator,
  maxPoints: number,
): Promise<Array<[number, number]>> {
  return await webglCanvas.evaluate(
    (element: HTMLCanvasElement, limit: number) => {
      const offscreen = document.createElement('canvas');
      offscreen.width = element.width;
      offscreen.height = element.height;
      const ctx = offscreen.getContext('2d');
      if (ctx === null) {
        return [] as Array<[number, number]>;
      }
      ctx.drawImage(element, 0, 0);
      const w = offscreen.width;
      const h = offscreen.height;
      const data = ctx.getImageData(0, 0, w, h).data;
      const offsets: Array<[number, number]> = [[0, 0], [-6, 0], [6, 0], [0, -6], [0, 6]];
      const found: Array<[number, number]> = [];
      let y = 12;
      while (y < h - 12 && found.length < limit) {
        let x = 12;
        while (x < w - 12 && found.length < limit) {
          let allMatch = true;
          for (const [dx, dy] of offsets) {
            const offset = ((y + dy) * w + (x + dx)) * 4;
            const r = data[offset];
            const g = data[offset + 1];
            const b = data[offset + 2];
            if (!(r > 110 && g > 35 && g < 210 && b < 95 && r - b > 70)) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            const nx = x / w;
            const ny = y / h;
            let farEnough = true;
            for (const existing of found) {
              if (Math.hypot(existing[0] - nx, existing[1] - ny) < 0.08) {
                farEnough = false;
                break;
              }
            }
            if (farEnough) {
              found.push([nx, ny]);
            }
          }
          x += 4;
        }
        y += 4;
      }
      return found;
    },
    maxPoints,
  );
}

// Journey 8: Milestone 8 — smooth version switching, printability stats,
// Customize parameter sliders, Quick 3D Edit (Rotate 90°, Plane Cut, Delete
// Object), multi-color 3D Laser Pointer + AI viewport snapshot, and populated
// Settings AiUsageCard + Live Model Picker visual capture.
async function runM8ToolsJourney(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  llm: MockLlmServer,
): Promise<number> {
  const m8ProjectId = await tracker.run('M8: create parametric workshop project & verify printability stats', async () => {
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
    await page.getByLabel('New project title').fill(M8_PROJECT_TITLE);
    await page.getByRole('button', { name: 'New Project' }).click();
    await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: M8_PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForDimensions(page, STARTER_DIMENSIONS);
    const statsText = await waitForPrintStats(page);
    assert.ok(statsText.includes('12 tris'), `Expected 12 tris for starter cube, got "${statsText}"`);
    return extractProjectIdFromUrl(page.url());
  });

  await tracker.run('M8: save parametric model & verify smooth version switching (no unmount, no "(previous version)")', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(PARAMETRIC_SCAD);
    await waitForVisibleText(page.locator('.cm-content'), 'cube([width, depth, height]);', STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 2, 'Manual', true);
    await waitForDimensions(page, PARAMETRIC_DIMENSIONS);
    const statsText = await waitForPrintStats(page);
    assert.ok(statsText.includes('3.0 cm³'), `Expected 3.0 cm³ for 20×15×10 box, got "${statsText}"`);

    // Tag the mounted CodePanel DOM node and watch dimensions for "(previous version)" while switching versions.
    await page.evaluate(() => {
      const codePanel = document.querySelector('.code-panel');
      if (codePanel === null) {
        throw new Error('CodePanel must be mounted before version switch');
      }
      codePanel.setAttribute('data-e2e-mounted', '1');
      const dimensions = document.querySelector('.model-preview-dimensions');
      if (dimensions === null) {
        throw new Error('Dimensions readout must be mounted before version switch');
      }
      const state = { sawPreviousVersion: false };
      if (dimensions.textContent !== null && dimensions.textContent.includes('(previous version)')) {
        state.sawPreviousVersion = true;
      }
      const observer = new MutationObserver(() => {
        if (dimensions.textContent !== null && dimensions.textContent.includes('(previous version)')) {
          state.sawPreviousVersion = true;
        }
      });
      observer.observe(dimensions, { childList: true, subtree: true, characterData: true });
      const win = window as unknown as Record<string, unknown>;
      win.__e2eSwitchObserver = observer;
      win.__e2eSwitchState = state;
    });

    await versionItem(page, 1).locator('.version-item-main').click();
    await waitForDimensions(page, STARTER_DIMENSIONS);
    await versionItem(page, 2).locator('.version-item-main').click();
    await waitForDimensions(page, PARAMETRIC_DIMENSIONS);

    const switchCheck = await page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      const observer = win.__e2eSwitchObserver as MutationObserver | undefined;
      if (observer !== undefined) {
        observer.disconnect();
      }
      const state = win.__e2eSwitchState as { sawPreviousVersion: boolean } | undefined;
      delete win.__e2eSwitchObserver;
      delete win.__e2eSwitchState;
      const codePanel = document.querySelector('.code-panel');
      return {
        sawPreviousVersion: state === undefined ? true : state.sawPreviousVersion,
        codePanelStayedMounted: codePanel !== null && codePanel.getAttribute('data-e2e-mounted') === '1',
      };
    });
    assert.equal(switchCheck.sawPreviousVersion, false, 'Dimensions must NEVER render "(previous version)" when switching versions');
    assert.equal(switchCheck.codePanelStayedMounted, true, 'CodePanel must stay mounted across version switches');
  });

  await tracker.run('M8: Customize (3) sliders update live 3D preview & save as v3', async () => {
    const customizeToggle = page.locator('.code-panel .customize-bar-toggle');
    await waitForVisibleText(customizeToggle, 'Customize (3)', STEP_TIMEOUT_MS);

    const widthSlider = page.locator('#scad-param-slider-width');
    const widthNumber = page.locator('#scad-param-number-width');
    await widthSlider.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await widthSlider.fill('30');
    assert.equal(await widthNumber.inputValue(), '30', 'Width number input must stay synced with slider');

    await waitForDimensions(page, PARAMETRIC_WIDENED_DIMENSIONS);
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 3, 'Manual', true);
    await waitForDimensions(page, PARAMETRIC_WIDENED_DIMENSIONS);
    await waitForEnabledState(saveButton, false, STEP_TIMEOUT_MS);
  });

  await tracker.run('M8: Quick 3D Edit — Rot Y preserves Customize sliders & Plane Cut trims height', async () => {
    const edit3dButton = page.locator('.model-preview-actions').getByRole('button', { name: '3D Edit' });
    await edit3dButton.click();
    assert.equal(await edit3dButton.getAttribute('aria-pressed'), 'true', '3D Edit toolbar must open');
    const toolbar = page.locator('.edit3d-toolbar');
    await toolbar.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await toolbar.getByRole('button', { name: 'Rot Y' }).click();
    await verifyVersionEntry(page, 4, 'Manual', true);
    await waitForDimensions(page, PARAMETRIC_ROTATED_DIMENSIONS);
    await waitForVisibleText(page.locator('.code-panel .customize-bar-toggle'), 'Customize (3)', STEP_TIMEOUT_MS);

    const frameBeforeCutPlane = await captureWebGlDataUrl(page);
    const planeCutButton = toolbar.getByRole('button', { name: 'Plane Cut' });
    await planeCutButton.click();
    assert.equal(await planeCutButton.getAttribute('aria-pressed'), 'true', 'Plane Cut subbar must open');
    await waitForVisibleText(toolbar.locator('.edit3d-cut-readout'), '15.0 / 30.0 mm', STEP_TIMEOUT_MS);

    const frameWithCutPlane = await captureWebGlDataUrl(page);
    assert.notEqual(
      frameWithCutPlane,
      frameBeforeCutPlane,
      'Opening Plane Cut must visually render the translucent cutting plane in the 3D scene',
    );

    await toolbar.getByRole('button', { name: 'Apply Cut' }).click();
    await verifyVersionEntry(page, 5, 'Manual', true);
    await waitForDimensions(page, PARAMETRIC_CUT_DIMENSIONS);
    await waitForVisibleText(page.locator('.code-panel .customize-bar-toggle'), 'Customize (3)', STEP_TIMEOUT_MS);
  });

  await tracker.run('M8: Quick 3D Edit — Delete Object detects 2 islands & saves 1-cube CAD Import', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(TWO_OBJECT_SCAD);
    await waitForVisibleText(page.locator('.cm-content'), 'translate([25, 0, 0])', STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 6, 'Manual', true);
    await waitForDimensions(page, TWO_OBJECT_DIMENSIONS);
    const twoObjStats = await waitForPrintStats(page);
    assert.ok(twoObjStats.includes('24 tris'), `Expected 24 tris for 2 cubes, got "${twoObjStats}"`);

    const toolbar = page.locator('.edit3d-toolbar');
    await toolbar.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(toolbar.locator('.edit3d-island-badge'), '2 objects detected', STEP_TIMEOUT_MS);

    const deleteObjButton = toolbar.getByRole('button', { name: 'Delete Object' });
    await waitForEnabledState(deleteObjButton, true, STEP_TIMEOUT_MS);
    await deleteObjButton.click();
    assert.equal(await deleteObjButton.getAttribute('aria-pressed'), 'true', 'Delete Object mode must activate');

    const webglCanvas = page.locator('.model-preview-canvas-wrap canvas');
    await webglCanvas.scrollIntoViewIfNeeded();
    await captureWebGlDataUrl(page);
    const canvasBox = await webglCanvas.boundingBox();
    assert.ok(canvasBox !== null && canvasBox.width > 0 && canvasBox.height > 0, '3D canvas must be visible for Delete Object');

    const meshPoints = await findRenderedMeshPoints(webglCanvas, 4);
    assert.ok(meshPoints.length > 0, 'Expected solid rendered orange cube pixels on the 3D WebGL canvas');

    let dialogSeen = false;
    const onDialog = (dialog: { message: () => string; accept: () => Promise<void> }): void => {
      assert.ok(
        dialog.message().includes('Delete this selected object'),
        `Unexpected confirm dialog during Delete Object: ${dialog.message()}`,
      );
      dialogSeen = true;
      void dialog.accept();
    };
    page.on('dialog', onDialog);
    try {
      for (const [nx, ny] of meshPoints) {
        const px = canvasBox.x + canvasBox.width * nx;
        const py = canvasBox.y + canvasBox.height * ny;
        await page.mouse.move(px, py);
        await sleep(150);
        await page.mouse.click(px, py);
        await sleep(200);
        if (dialogSeen) {
          break;
        }
      }
    } finally {
      page.off('dialog', onDialog);
    }
    assert.equal(
      dialogSeen,
      true,
      `Clicking rendered cube pixels (${JSON.stringify(meshPoints)}, box=${JSON.stringify(canvasBox)}) in Delete Object mode must trigger the delete confirm dialog`,
    );

    await verifyVersionEntry(page, 7, 'CAD Import', true);
    await waitForDimensions(page, STARTER_DIMENSIONS);
    const remainingStats = await waitForPrintStats(page);
    assert.ok(remainingStats.includes('12 tris'), `Expected 12 tris after deleting 1 cube, got "${remainingStats}"`);
  });

  await tracker.run('M8: Multi-color 3D Laser Pointer (Red + Green) + AI snapshot & desktop screenshot', async () => {
    await page.evaluate(() => {
      window.scrollTo(0, 0);
    });
    // Wait two frames so OrbitControls framing settles on the centered 10mm cube.
    await captureWebGlDataUrl(page);

    const laserButton = page.locator('.model-preview-actions').getByRole('button', { name: 'Laser' });
    await laserButton.click();
    assert.equal(await laserButton.getAttribute('aria-pressed'), 'true', 'Laser mode must activate');

    const laserControls = page.locator('.laser-controls');
    await laserControls.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    const laserCanvas = page.locator('.model-preview-laser-canvas-active');
    await laserCanvas.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    const box = await laserCanvas.boundingBox();
    assert.ok(box !== null && box.width > 0 && box.height > 0, 'Laser overlay canvas must have a visible size');

    // Paint Red laser stroke across upper half of the centered 10 mm cube.
    await page.mouse.move(box.x + box.width * 0.43, box.y + box.height * 0.42);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.54, box.y + box.height * 0.47, { steps: 10 });
    await page.mouse.up();

    const promptPanel = page.locator('.prompt-panel');
    const redChip = promptPanel.locator('.prompt-laser-chip', { hasText: 'Red' });
    await redChip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    // Switch swatch to Green and paint a second stroke across the lower half of the cube.
    const greenSwatch = laserControls.getByRole('button', { name: 'Green' });
    await greenSwatch.click();
    assert.equal(await greenSwatch.getAttribute('aria-pressed'), 'true', 'Green laser swatch must activate');
    await page.mouse.move(box.x + box.width * 0.46, box.y + box.height * 0.53);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.57, box.y + box.height * 0.58, { steps: 10 });
    await page.mouse.up();

    const greenChip = promptPanel.locator('.prompt-laser-chip', { hasText: 'Green' });
    await greenChip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(promptPanel.locator('.prompt-laser-head .field-label'), 'Laser marks (2 marked regions)', STEP_TIMEOUT_MS);
    await waitForTextMatch(laserControls.locator('.laser-controls-hint'), /^[1-9]\d* 3D pts marked/, STEP_TIMEOUT_MS);

    const viewportCheckbox = promptPanel.locator('.prompt-viewport-label input[type="checkbox"]');
    assert.equal(await viewportCheckbox.isChecked(), true, 'Laser marks must auto-check Include current 3D view');
    assert.equal(await viewportCheckbox.isDisabled(), true, 'Include current 3D view must lock enabled while laser marks exist');

    await saveScreenshot(page, 'm8-laser-3dedit-desktop.png');

    await page.locator('#prompt-textarea').fill(LASER_AI_PROMPT);
    llm.takeRequests();
    await promptPanel.getByRole('button', { name: 'Generate with AI' }).click();

    await verifyVersionEntry(page, 8, 'AI', true);
    await waitForDimensions(page, LASER_AI_DIMENSIONS);
    await waitForVisibleText(page.locator('.code-panel .customize-bar-toggle'), 'Customize (3)', STEP_TIMEOUT_MS);
    await promptPanel.locator('.prompt-laser-box').waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

    const requests = llm.takeRequests();
    assert.equal(requests.length, 1, 'Laser Pointer AI generation must send exactly one LLM request');
    const request = requests[0];
    assert.equal(request.authorization, `Bearer ${MOCK_API_KEY}`);
    assert.equal(request.body.model, PICKER_VISION_MODEL_ID);
    const userContent = request.body.messages[1].content;
    assert.ok(Array.isArray(userContent), 'Laser Pointer generation must send multimodal content with viewport snapshot');
    let combinedText = '';
    const imageUrls: string[] = [];
    for (const part of userContent) {
      if (part.type === 'text' && part.text !== undefined) {
        combinedText += `${part.text}\n`;
      }
      if (part.type === 'image_url' && part.image_url !== undefined) {
        imageUrls.push(part.image_url.url);
      }
    }
    assert.equal(imageUrls.length, 1, 'Exactly one composited 3D viewport snapshot must be attached');
    const jpegPrefix = 'data:image/jpeg;base64,';
    assert.ok(
      imageUrls[0].startsWith(jpegPrefix),
      `Viewport snapshot must be a JPEG data URL, got ${imageUrls[0].slice(0, 40)}`,
    );
    verifyJpegBytes(Buffer.from(imageUrls[0].slice(jpegPrefix.length), 'base64'), 'Laser viewport snapshot');
    assert.ok(combinedText.includes('Red region:'), `Prompt text must include Red region mm coordinates:\n${combinedText}`);
    assert.ok(combinedText.includes('Green region:'), `Prompt text must include Green region mm coordinates:\n${combinedText}`);
    assert.ok(combinedText.includes('mm, center'), `Prompt text must include native OpenSCAD mm coordinates:\n${combinedText}`);
    assert.ok(combinedText.includes(LASER_AI_PROMPT), 'Prompt text must carry the user laser instruction');
  });

  await tracker.run('M8: Settings AiUsageCard shows real token totals & live model picker screenshot', async () => {
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.waitForURL(`${baseUrl}/settings`, { timeout: STEP_TIMEOUT_MS });
    const usageCard = page.locator('section.usage-card');
    await usageCard.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const expectedRequests = 4;
    const expectedPromptTokens = expectedRequests * MOCK_PROMPT_TOKENS;
    const expectedCompletionTokens = expectedRequests * MOCK_COMPLETION_TOKENS;

    const totalTile = usageCard.locator('.usage-stat-tile', { hasText: 'Total Requests' }).locator('.usage-stat-value');
    const statusTile = usageCard.locator('.usage-stat-tile', { hasText: 'Succeeded / Errors' }).locator('.usage-stat-value');
    const promptTile = usageCard.locator('.usage-stat-tile', { hasText: 'Prompt Tokens' }).locator('.usage-stat-value');
    const completionTile = usageCard.locator('.usage-stat-tile', { hasText: 'Completion Tokens' }).locator('.usage-stat-value');

    await waitForVisibleText(totalTile, expectedRequests.toLocaleString(), STEP_TIMEOUT_MS);
    await waitForVisibleText(statusTile, `${expectedRequests.toLocaleString()} / 0`, STEP_TIMEOUT_MS);
    await waitForVisibleText(promptTile, expectedPromptTokens.toLocaleString(), STEP_TIMEOUT_MS);
    await waitForVisibleText(completionTile, expectedCompletionTokens.toLocaleString(), STEP_TIMEOUT_MS);

    const usageRows = usageCard.locator('.usage-table tbody tr');
    assert.equal(await usageRows.count(), expectedRequests, 'Usage table must list all 4 AI generation requests');
    await waitForVisibleText(usageRows.first(), `${MOCK_PROMPT_TOKENS} / ${MOCK_COMPLETION_TOKENS}`, STEP_TIMEOUT_MS);

    const llmCard = page.locator('section.settings-card').first();
    const loadModelsButton = llmCard.getByRole('button', { name: 'Load Available Models' });
    await waitForEnabledState(loadModelsButton, true, STEP_TIMEOUT_MS);
    await loadModelsButton.click();
    await waitForVisibleText(llmCard.locator('.model-picker-head .field-label'), 'Available Models (2)', STEP_TIMEOUT_MS);
    const visionOption = llmCard.locator('button.model-picker-item', { hasText: PICKER_VISION_MODEL_NAME });
    assert.equal(await visionOption.getAttribute('aria-pressed'), 'true', 'Saved Vision model must be highlighted in picker');

    await saveScreenshot(page, 'm8-settings-desktop.png');
  });

  return m8ProjectId;
}

function buildAuditTargets(
  alicePage: Page,
  bobPage: Page,
  aliceProjectId: number,
  m8ProjectId: number,
  lithophaneRemixProjectId: number,
  cadRemixProjectId: number,
): AuditTarget[] {
  return [
    {
      label: 'alice dashboard',
      page: alicePage,
      path: '/',
      waitUntilReady: async () => {
        await alicePage.locator('a.project-card-link', { hasText: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'alice project',
      page: alicePage,
      path: `/projects/${aliceProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(alicePage, CAD_OBJ_DIMENSIONS);
        await versionItem(alicePage, LATEST_ALICE_VERSION_NUMBER).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
        const canvasBox = await alicePage.locator('.model-preview-canvas-wrap canvas').boundingBox();
        assert.ok(canvasBox !== null && canvasBox.width > 0 && canvasBox.height > 0, '3D canvas must be visible');
      },
    },
    {
      label: 'alice m8 parametric project',
      page: alicePage,
      path: `/projects/${m8ProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(alicePage, LASER_AI_DIMENSIONS);
        await waitForVisibleText(alicePage.locator('.code-panel .customize-bar-toggle'), 'Customize (3)', STEP_TIMEOUT_MS);
      },
    },
    {
      label: 'alice explore',
      page: alicePage,
      path: '/explore',
      waitUntilReady: async () => {
        await alicePage.locator('article.explore-card', { hasText: PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'alice settings',
      page: alicePage,
      path: '/settings',
      waitUntilReady: async () => {
        await waitForVisibleText(
          alicePage.locator('section.settings-card').first().locator('.key-badge'),
          'Saved (ends in ••••9876)',
          STEP_TIMEOUT_MS,
        );
        await alicePage.locator('section.usage-card').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'bob lithophane remixed project',
      page: bobPage,
      path: `/projects/${lithophaneRemixProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, expectedLithophaneDimensions());
        await versionItem(bobPage, 1).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'bob cad remixed project',
      page: bobPage,
      path: `/projects/${cadRemixProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, CAD_OBJ_DIMENSIONS);
        await versionItem(bobPage, 1).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
    {
      label: 'bob viewing alice project',
      page: bobPage,
      path: `/projects/${aliceProjectId}`,
      waitUntilReady: async () => {
        await waitForDimensions(bobPage, CAD_OBJ_DIMENSIONS);
        await bobPage.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      },
    },
  ];
}

async function runMobileCadAudit(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  projectId: number,
): Promise<void> {
  await tracker.run('Audit: mobile 390×844 CAD Files tab overflow check & screenshot', async () => {
    await page.setViewportSize(NARROW_VIEWPORT);
    await page.goto(`${baseUrl}/projects/${projectId}`, { waitUntil: 'domcontentloaded' });
    await waitForDimensions(page, CAD_OBJ_DIMENSIONS);
    await page.getByRole('tab', { name: /CAD Files/ }).click();
    await cadItem(page, OBJ_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await cadItem(page, STEP_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await cadItem(page, SVG_FILENAME).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth,
      `Mobile CAD panel overflows horizontally: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    await auditPageLayout(
      {
        label: 'alice project CAD tab',
        page,
        path: `/projects/${projectId}`,
        waitUntilReady: async () => {},
      },
      'narrow 390×844',
    );
    await saveScreenshot(page, 'm7-cad-mobile.png');
  });
}

async function runMobileCustomizeAudit(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  m8ProjectId: number,
): Promise<void> {
  await tracker.run('Audit: mobile 390×844 3D toolbar & Customize sliders overflow check & screenshot', async () => {
    await page.setViewportSize(NARROW_VIEWPORT);
    await page.goto(`${baseUrl}/projects/${m8ProjectId}`, { waitUntil: 'domcontentloaded' });
    await waitForDimensions(page, LASER_AI_DIMENSIONS);
    await waitForPrintStats(page);

    const actions = page.locator('.model-preview-actions');
    await actions.getByRole('button', { name: 'Laser' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await actions.getByRole('button', { name: '3D Edit' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await actions.getByRole('button', { name: 'Wireframe' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await waitForVisibleText(page.locator('.code-panel .customize-bar-toggle'), 'Customize (3)', STEP_TIMEOUT_MS);
    await page.locator('#scad-param-slider-width').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth,
      `Mobile M8 Customize & 3D toolbar overflows horizontally: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    await auditPageLayout(
      {
        label: 'alice m8 customize mobile',
        page,
        path: `/projects/${m8ProjectId}`,
        waitUntilReady: async () => {},
      },
      'narrow 390×844',
    );
    await saveScreenshot(page, 'm8-customize-mobile.png');
  });
}

// Pick the two most widely separated rendered mesh points for a clear 3D ruler span.
function pickFarthestPointPair(
  points: Array<[number, number]>,
): { pointA: [number, number]; pointB: [number, number] } {
  assert.ok(points.length >= 2, `Expected at least 2 distinct rendered mesh points, found ${points.length}`);
  let bestA = points[0];
  let bestB = points[1];
  let bestDist = 0;
  for (const [idxA, ptA] of points.entries()) {
    for (const [idxB, ptB] of points.entries()) {
      if (idxB <= idxA) {
        continue;
      }
      const dist = Math.hypot(ptB[0] - ptA[0], ptB[1] - ptA[1]);
      if (dist > bestDist) {
        bestDist = dist;
        bestA = ptA;
        bestB = ptB;
      }
    }
  }
  return { pointA: bestA, pointB: bestB };
}

// Journey 10: Milestone 9 — 3DPrintSmith branding, Dashboard Quick Start Bar
// (Import CAD / STL, Photo Lithophane, Browse Explore), Overhang (>45°) &
// Floating-Part visualizer, 3D Ruler (Measure), multi-format STL/OBJ/GLB
// export, and mobile 390×844 toolbar overflow audit.
async function runM9Journey(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
): Promise<void> {
  await tracker.run('M9: 3DPrintSmith branding & Dashboard Quick Start bar desktop capture', async () => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const brand = page.locator('.navbar-brand');
    await waitForVisibleText(brand, BRAND_NAME, STEP_TIMEOUT_MS);
    const brandText = await brand.textContent();
    assert.equal(brandText === null ? '' : brandText.trim(), BRAND_NAME, 'Navbar brand text must be 3DPrintSmith');
    assert.equal(await page.title(), BRAND_NAME, 'Document title must be 3DPrintSmith');

    await page.getByRole('button', { name: 'New Project' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await assertAbsent(page.locator('section.starter-templates'), 'Old starter template cards must be removed');
    const quickStart = page.locator('section.quick-start-bar');
    await quickStart.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await quickStart.getByRole('button', { name: 'Import CAD / STL' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await quickStart.getByRole('button', { name: 'Photo Lithophane' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await quickStart.getByRole('link', { name: 'Browse Explore' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await auditPageLayout(
      {
        label: 'alice m9 dashboard quickstart',
        page,
        path: '/',
        waitUntilReady: async () => {},
      },
      'desktop 1280×800',
    );
    await saveScreenshot(page, 'm9-dashboard-quickstart-desktop.png');
  });

  await tracker.run('M9: "Import CAD / STL" quick-start opens directly on CAD Files tab (?tab=cad)', async () => {
    await page
      .locator('section.quick-start-bar')
      .getByRole('button', { name: 'Import CAD / STL' })
      .click();
    await page.waitForURL(/\/projects\/\d+\?tab=cad$/, { timeout: STEP_TIMEOUT_MS });
    const parsedUrl = new URL(page.url());
    assert.equal(parsedUrl.searchParams.get('tab'), 'cad', 'Import CAD / STL URL must include ?tab=cad');
    await page.getByRole('heading', { name: 'CAD Import' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const cadTab = page.getByRole('tab', { name: /CAD Files/ });
    await cadTab.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await cadTab.getAttribute('aria-selected'), 'true', 'CAD Files tab must open selected');
    await page.locator('.cad-dropzone').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  });

  await tracker.run('M9: "Photo Lithophane" quick-start opens directly on Images tab', async () => {
    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
    await page
      .locator('section.quick-start-bar')
      .getByRole('button', { name: 'Photo Lithophane' })
      .click();
    await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
    await page.getByRole('heading', { name: 'Lithophane Project' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    const imagesTab = page.getByRole('tab', { name: /Images/ });
    await imagesTab.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    assert.equal(await imagesTab.getAttribute('aria-selected'), 'true', 'Images tab must open selected');
    await page.locator('.image-panel').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForDimensions(page, STARTER_DIMENSIONS);
  });

  const m9ProjectId = await tracker.run(
    'M9: Parametric model renders cleanly (0 floating parts) with Customize (4) sliders',
    async () => {
      await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
      await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
      await page.getByLabel('New project title').fill(M9_PROJECT_TITLE);
      await page.getByRole('button', { name: 'New Project' }).click();
      await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
      await page.getByRole('heading', { name: M9_PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForDimensions(page, STARTER_DIMENSIONS);

      await saveCodeInEditor(page, M9_PARAMETRIC_SCAD, 'wall = 3; // [2:6]');
      await verifyVersionEntry(page, 2, 'Manual', true);
      await waitForDimensions(page, M9_PARAMETRIC_DIMENSIONS);
      await assertAbsent(
        page.locator('.model-preview-floating-warning'),
        'Grounded parametric model must have 0 floating parts',
      );

      await waitForVisibleText(page.locator('.code-panel .customize-bar-toggle'), 'Customize (4)', STEP_TIMEOUT_MS);
      for (const paramName of ['width', 'depth', 'height', 'wall']) {
        await page.locator(`#scad-param-slider-${paramName}`).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      }
      return extractProjectIdFromUrl(page.url());
    },
  );

  await tracker.run('M9: Overhangs (>45°) & automatic Floating-Part visualizer highlight in WebGL', async () => {
    const saveButton = page.getByRole('button', { name: 'Save as version' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(M9_OVERHANG_FLOATING_SCAD);
    await waitForVisibleText(page.locator('.cm-content'), 'translate([30, 0, 8])', STEP_TIMEOUT_MS);
    await waitForEnabledState(saveButton, true, STEP_TIMEOUT_MS);
    await saveButton.click();

    await verifyVersionEntry(page, 3, 'Manual', true);
    await waitForDimensions(page, M9_OVERHANG_DIMENSIONS);

    const floatingPill = page.locator('.model-preview-meta .model-preview-floating-warning');
    await floatingPill.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(floatingPill, 'Floating part', STEP_TIMEOUT_MS);

    // Tilt the camera down to a low 3/4 view via OrbitControls so the underside
    // of the steep overhang shelf and floating cube is directly visible in 3D.
    const webglCanvas = page.locator('.model-preview-canvas-wrap canvas');
    await webglCanvas.scrollIntoViewIfNeeded();
    const box = await webglCanvas.boundingBox();
    assert.ok(box !== null && box.width > 0 && box.height > 0, '3D canvas must be visible for Overhangs check');
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.55);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.44, { steps: 10 });
    await page.mouse.up();
    await sleep(350);

    const frameBeforeOverhangs = await captureWebGlDataUrl(page);
    const overhangsButton = page.locator('.model-preview-actions').getByRole('button', { name: 'Overhangs' });
    await waitForEnabledState(overhangsButton, true, STEP_TIMEOUT_MS);
    assert.equal(await overhangsButton.getAttribute('aria-pressed'), 'false', 'Overhangs must start inactive');
    await overhangsButton.click();
    assert.equal(await overhangsButton.getAttribute('aria-pressed'), 'true', 'Overhangs must toggle active');

    const overhangBadge = page.locator('.model-preview-meta .model-preview-overhang-badge');
    await waitForTextMatch(overhangBadge, /^(\d+(?:\.\d+)?|<0\.1)% overhangs \(>45°\)$/, STEP_TIMEOUT_MS);

    const frameWithOverhangs = await captureWebGlDataUrl(page);
    assert.notEqual(
      frameWithOverhangs,
      frameBeforeOverhangs,
      'Enabling Overhangs must visually update the WebGL canvas with bright orange highlight',
    );
  });

  await tracker.run('M9: 3D Ruler (Measure) two-point distance, deltas, desktop screenshot & Clear', async () => {
    const measureButton = page.locator('.model-preview-actions').getByRole('button', { name: 'Measure' });
    await waitForEnabledState(measureButton, true, STEP_TIMEOUT_MS);
    await measureButton.click();
    assert.equal(await measureButton.getAttribute('aria-pressed'), 'true', 'Measure must toggle active');

    const measureControls = page.locator('.measure-controls');
    await measureControls.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await waitForVisibleText(
      measureControls,
      'Click any point on the model to start measuring.',
      STEP_TIMEOUT_MS,
    );

    const webglCanvas = page.locator('.model-preview-canvas-wrap canvas');
    await webglCanvas.scrollIntoViewIfNeeded();
    await captureWebGlDataUrl(page);
    const box = await webglCanvas.boundingBox();
    assert.ok(box !== null && box.width > 0 && box.height > 0, '3D canvas must be visible for Measure');

    const meshPoints = await findRenderedMeshPoints(webglCanvas, 16);
    const { pointA, pointB } = pickFarthestPointPair(meshPoints);

    await page.mouse.click(box.x + box.width * pointA[0], box.y + box.height * pointA[1]);
    await waitForVisibleText(
      measureControls,
      'Point A placed — click a second point to measure distance.',
      STEP_TIMEOUT_MS,
    );

    await page.mouse.click(box.x + box.width * pointB[0], box.y + box.height * pointB[1]);
    const distanceText = await waitForTextMatch(
      measureControls.locator('.measure-controls-distance'),
      /^Distance: (\d+\.\d{2}) mm$/,
      STEP_TIMEOUT_MS,
    );
    const distanceMatch = /^Distance: (\d+\.\d{2}) mm$/.exec(distanceText);
    assert.ok(distanceMatch !== null && Number(distanceMatch[1]) > 0, `Measured distance must be > 0 mm, got "${distanceText}"`);

    const deltasText = await waitForTextMatch(
      measureControls.locator('.measure-controls-deltas'),
      /^ΔX \d+\.\d · ΔY \d+\.\d · ΔZ \d+\.\d mm$/,
      STEP_TIMEOUT_MS,
    );
    assert.ok(deltasText.includes('ΔX') && deltasText.includes('ΔY') && deltasText.includes('ΔZ'));

    // Let R3F render the cyan pins and connecting ruler line before capturing screenshot.
    await captureWebGlDataUrl(page);
    await saveScreenshot(page, 'm9-overhangs-measure-desktop.png');

    const clearButton = measureControls.getByRole('button', { name: 'Clear' });
    await waitForEnabledState(clearButton, true, STEP_TIMEOUT_MS);
    await clearButton.click();
    await waitForVisibleText(
      measureControls,
      'Click any point on the model to start measuring.',
      STEP_TIMEOUT_MS,
    );
    await waitForEnabledState(clearButton, false, STEP_TIMEOUT_MS);
  });

  await tracker.run('M9: Multi-format 3D export (OBJ, GLB, binary STL)', async () => {
    const objResult = await downloadAndVerifyObj(page);
    assert.ok(objResult.vertexCount >= 8, `Expected >= 8 OBJ vertices, got ${objResult.vertexCount}`);
    assert.ok(objResult.faceCount >= 12, `Expected >= 12 OBJ faces, got ${objResult.faceCount}`);

    const glbResult = await downloadAndVerifyGlb(page);
    assert.equal(glbResult.version, GLB_VERSION);
    assert.ok(glbResult.byteLength > 100, `Expected non-trivial GLB payload, got ${glbResult.byteLength} bytes`);

    const stlResult = await downloadAndVerifyStl(page);
    assert.ok(stlResult.triangleCount >= 12, `Expected >= 12 STL triangles, got ${stlResult.triangleCount}`);
  });

  await tracker.run('M9: Mobile 390×844 toolbar overflow audit with Overhangs & Measure active', async () => {
    await page.setViewportSize(NARROW_VIEWPORT);

    const overhangsButton = page.locator('.model-preview-actions').getByRole('button', { name: 'Overhangs' });
    const measureButton = page.locator('.model-preview-actions').getByRole('button', { name: 'Measure' });
    assert.equal(await overhangsButton.getAttribute('aria-pressed'), 'true', 'Overhangs must stay active on mobile');
    assert.equal(await measureButton.getAttribute('aria-pressed'), 'true', 'Measure must stay active on mobile');
    await page.locator('.model-preview-floating-warning').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await page.locator('.model-preview-overhang-badge').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await page.locator('.measure-controls').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await page.locator('.model-preview-export-group').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

    await captureWebGlDataUrl(page);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth,
      `Mobile M9 toolbar overflows horizontally: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    await auditPageLayout(
      {
        label: 'alice m9 mobile toolbar',
        page,
        path: `/projects/${m9ProjectId}`,
        waitUntilReady: async () => {},
      },
      'narrow 390×844',
    );
    await saveScreenshot(page, 'm9-mobile-toolbar.png');
  });
}

// Journey 11: Milestone 10 + Milestone 11 — Dark/Light workshop theme toggle
// with reload persistence, CSRF-clean starter template creation, full OpenSCAD
// Customizer (number/string/boolean/enum + Reset defaults + Bob public
// Customize & 3MF download + Watertight badge), curved arc (120°) & 360°
// cylinder lithophanes + modal focus-trap/Escape + Backlit preview, extended
// 3D Edit (Drop to Bed, Resize mm, Text Stamp with bundled fonts), Section Z
// slicer & camera snap views, Version Diff modal + `from vN` branch badge, and
// real in-browser BOSL2 + MCAD library compilation in the OpenSCAD Web Worker.
async function runM11Journey(
  tracker: FailureTracker,
  alicePage: Page,
  bobPage: Page,
  baseUrl: string,
): Promise<void> {
  const m11ProjectId = await tracker.run(
    'M11: Dark theme toggle persists across reload & New Project creates with HTTP 201 (CSRF clean)',
    async () => {
      await alicePage.setViewportSize(DESKTOP_VIEWPORT);
      await bobPage.setViewportSize(DESKTOP_VIEWPORT);
      await alicePage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await alicePage.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const themeToggle = alicePage.locator('button.navbar-theme-toggle');
      await themeToggle.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      assert.equal(await readDocumentTheme(alicePage), 'light', 'Workshop theme must start in light mode');

      await themeToggle.click();
      assert.equal(await readDocumentTheme(alicePage), 'dark', 'Clicking theme toggle must set dataset.theme = dark');
      assert.equal(await themeToggle.getAttribute('aria-label'), 'Switch to light theme');

      await alicePage.reload({ waitUntil: 'domcontentloaded' });
      await alicePage.getByRole('heading', { name: 'My Projects' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await alicePage.locator('section.quick-start-bar').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      assert.equal(await readDocumentTheme(alicePage), 'dark', 'Dark theme must persist across page.reload()');
      assert.equal(await themeToggle.getAttribute('aria-label'), 'Switch to light theme');

      await saveScreenshot(alicePage, 'm11-01-dashboard-dark.png');

      await alicePage.getByLabel('New project title').fill(M11_PROJECT_TITLE);
      const createResponsePromise = alicePage.waitForResponse(
        (response) =>
          response.url().endsWith('/api/projects') && response.request().method() === 'POST',
        { timeout: STEP_TIMEOUT_MS },
      );
      await alicePage.getByRole('button', { name: 'New Project' }).click();
      const createResponse = await createResponsePromise;
      assert.equal(
        createResponse.status(),
        201,
        `New Project creation must return 201 (CSRF same-origin), got ${createResponse.status()}`,
      );

      await alicePage.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
      await alicePage.getByRole('heading', { name: M11_PROJECT_TITLE }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForDimensions(alicePage, STARTER_DIMENSIONS);
      return extractProjectIdFromUrl(alicePage.url());
    },
  );

  await tracker.run(
    'M11: Full Customizer (number/string/boolean/enum), Reset defaults, Watertight badge & Bob public Customize + 3MF download',
    async () => {
      await saveCodeInEditor(alicePage, M11_CUSTOMIZER_SCAD, 'shape_mode = "box";');
      await verifyVersionEntry(alicePage, 2, 'Manual', true);
      await waitForDimensions(alicePage, M11_CUSTOMIZER_BASE_DIMENSIONS);

      const watertightBadge = alicePage.locator('.model-preview-mesh-badge-ok');
      await waitForVisibleText(watertightBadge, 'Watertight', STEP_TIMEOUT_MS);
      await waitForVisibleText(alicePage.locator('.code-panel .customize-bar-toggle'), 'Customize (4)', STEP_TIMEOUT_MS);

      const widthSlider = alicePage.locator('#scad-param-slider-block_w');
      const widthNumber = alicePage.locator('#scad-param-number-block_w');
      const labelInput = alicePage.locator('#scad-param-string-tag_label');
      const bossCheckbox = alicePage.locator('#scad-param-bool-add_boss');
      const modeSelect = alicePage.locator('#scad-param-enum-shape_mode');

      await widthSlider.fill('30');
      assert.equal(await widthNumber.inputValue(), '30', 'Number input must sync with slider');
      await waitForDimensions(alicePage, M11_CUSTOMIZER_WIDENED_DIMENSIONS);

      await labelInput.fill('3D');
      assert.equal(await labelInput.inputValue(), '3D', 'String Customizer input must accept edits');

      await bossCheckbox.check();
      await waitForDimensions(alicePage, M11_CUSTOMIZER_BOSS_DIMENSIONS);

      await modeSelect.selectOption('1');
      await waitForDimensions(alicePage, M11_CUSTOMIZER_ENUM_DIMENSIONS);

      const resetButton = alicePage.locator('button.customize-bar-reset');
      await resetButton.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await resetButton.click();

      await resetButton.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
      await waitForDimensions(alicePage, M11_CUSTOMIZER_BASE_DIMENSIONS);
      assert.equal(await widthNumber.inputValue(), '24', 'Reset defaults must restore numeric param');
      assert.equal(await labelInput.inputValue(), 'PS', 'Reset defaults must restore string param');
      assert.equal(await bossCheckbox.isChecked(), false, 'Reset defaults must restore boolean param');
      assert.equal(await modeSelect.inputValue(), '0', 'Reset defaults must restore enum param');

      await alicePage.getByRole('button', { name: 'Make Public' }).click();
      await alicePage.getByRole('button', { name: 'Make Private' }).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      await bobPage.goto(`${baseUrl}/projects/${m11ProjectId}`, { waitUntil: 'domcontentloaded' });
      await waitForDimensions(bobPage, M11_CUSTOMIZER_BASE_DIMENSIONS);
      await bobPage.locator('.code-panel-readonly').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForVisibleText(bobPage.locator('.code-panel .customize-bar-toggle'), 'Customize (4)', STEP_TIMEOUT_MS);
      await waitForVisibleText(
        bobPage.locator('.customize-bar-hint'),
        'Previewing custom values — download STL/3MF above',
        STEP_TIMEOUT_MS,
      );

      await bobPage.locator('#scad-param-slider-block_w').fill('34');
      await bobPage.locator('#scad-param-bool-add_boss').check();
      await waitForDimensions(bobPage, M11_CUSTOMIZER_BOB_DIMENSIONS);
      await waitForVisibleText(bobPage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      const threeMf = await downloadAndVerifyThreeMf(bobPage);
      assert.ok(threeMf.byteLength > 200, `Expected valid 3MF archive size > 200 bytes, got ${threeMf.byteLength}`);
    },
  );

  await tracker.run(
    'M11: Modal focus-trap/Escape, Curved Arc (120°) & 360° Cylinder lithophanes + Backlit dark screenshot',
    async () => {
      const pngBytes = await createContrastPng(alicePage);
      await alicePage.locator('input.image-panel-file-input').setInputFiles({
        name: M11_LITHO_FILENAME,
        mimeType: 'image/png',
        buffer: pngBytes,
      });
      const uploaded = imageItem(alicePage, M11_LITHO_FILENAME);
      await uploaded.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const lithoTrigger = uploaded.getByRole('button', { name: 'Lithophane' });
      await lithoTrigger.click();
      const dialog = alicePage.getByRole('dialog', { name: 'Generate Lithophane' });
      await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const focusInsideOnOpen = await dialog.evaluate((el) => el.contains(document.activeElement));
      assert.equal(focusInsideOnOpen, true, 'Modal focus trap must move focus inside Lithophane dialog on open');

      await alicePage.keyboard.press('Shift+Tab');
      const focusInsideAfterShiftTab = await dialog.evaluate((el) => el.contains(document.activeElement));
      assert.equal(focusInsideAfterShiftTab, true, 'Shift+Tab must remain trapped inside Lithophane dialog');

      await alicePage.keyboard.press('Tab');
      const focusInsideAfterTab = await dialog.evaluate((el) => el.contains(document.activeElement));
      assert.equal(focusInsideAfterTab, true, 'Tab must remain trapped inside Lithophane dialog');

      await alicePage.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
      const triggerRestored = await lithoTrigger.evaluate((el) => document.activeElement === el);
      assert.equal(triggerRestored, true, 'Closing modal with Escape must restore focus to triggering button');

      // Reopen and generate a 120° Curved Arc lithophane.
      await lithoTrigger.click();
      await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      const arcButton = dialog.getByRole('button', { name: 'Curved Arc', exact: true });
      await arcButton.click();
      assert.equal(await arcButton.getAttribute('aria-pressed'), 'true', 'Curved Arc shape must activate');
      await waitForVisibleText(dialog.locator('.lithophane-slider-value'), '120°', STEP_TIMEOUT_MS);
      await dialog.getByLabel('Width (mm)', { exact: true }).fill('40');
      await waitForVisibleText(dialog.locator('.lithophane-estimate'), '120°', STEP_TIMEOUT_MS);
      await dialog.getByRole('button', { name: 'Generate Lithophane' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: RENDER_TIMEOUT_MS });

      await verifyVersionEntry(alicePage, 3, 'Lithophane', true);
      await waitForVisibleText(
        versionItem(alicePage, 3).locator('.version-prompt'),
        'Curved lithophane (120°, 40mm)',
        STEP_TIMEOUT_MS,
      );
      await waitForVisibleText(alicePage.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
      await waitForVisibleText(alicePage.getByRole('tab', { name: /CAD Files/ }), 'CAD Files (1)', STEP_TIMEOUT_MS);
      await waitForDimensionsMatch(alicePage, /^[1-9]\d*\.\d × [1-9]\d*\.\d × 25\.0 mm$/);
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      // Generate a 360° Cylinder lithophane as well.
      await lithoTrigger.click();
      await dialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      const cylinderButton = dialog.getByRole('button', { name: '360° Cylinder', exact: true });
      await cylinderButton.click();
      assert.equal(await cylinderButton.getAttribute('aria-pressed'), 'true', '360° Cylinder shape must activate');
      await dialog.getByLabel('Circumference (mm)', { exact: true }).fill('48');
      await waitForVisibleText(dialog.locator('.lithophane-estimate'), 'Estimated cylinder: Ø', STEP_TIMEOUT_MS);
      await dialog.getByRole('button', { name: 'Generate Lithophane' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: RENDER_TIMEOUT_MS });

      await verifyVersionEntry(alicePage, 4, 'Lithophane', true);
      await waitForVisibleText(
        versionItem(alicePage, 4).locator('.version-prompt'),
        'Cylinder lithophane (48mm)',
        STEP_TIMEOUT_MS,
      );
      await waitForVisibleText(alicePage.getByRole('tab', { name: /CAD Files/ }), 'CAD Files (2)', STEP_TIMEOUT_MS);
      await waitForDimensionsMatch(alicePage, /^[1-9]\d*\.\d × [1-9]\d*\.\d × 30\.0 mm$/);
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      // Toggle Backlit lithophane preview mode and capture dark screenshot.
      const backlitButton = alicePage.locator('.model-preview-actions').getByRole('button', { name: 'Backlit', exact: true });
      assert.equal(await backlitButton.getAttribute('aria-pressed'), 'false', 'Backlit must start inactive');
      await backlitButton.click();
      assert.equal(await backlitButton.getAttribute('aria-pressed'), 'true', 'Backlit must toggle active');
      await captureWebGlDataUrl(alicePage);
      await saveScreenshot(alicePage, 'm11-02-backlit-dark.png');

      await backlitButton.click();
      assert.equal(await backlitButton.getAttribute('aria-pressed'), 'false', 'Backlit must toggle back off');
    },
  );

  await tracker.run(
    'M11: Extended 3D Edit (Drop to Bed, Resize mm, Text Stamp) + Section Z slicer & Camera Snap views',
    async () => {
      await saveCodeInEditor(alicePage, M11_FLOATING_BOX_SCAD, 'translate([0, 0, 5])');
      await verifyVersionEntry(alicePage, 5, 'Manual', true);
      await waitForDimensions(alicePage, M11_BOX_DIMENSIONS);

      const edit3dButton = alicePage.locator('.model-preview-actions').getByRole('button', { name: '3D Edit' });
      await edit3dButton.click();
      assert.equal(await edit3dButton.getAttribute('aria-pressed'), 'true');
      const toolbar = alicePage.locator('.edit3d-toolbar');
      await toolbar.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      // Drop to Bed lowers rawMinZ from 5 mm to 0 mm, then disables once grounded.
      const dropToBedButton = toolbar.getByRole('button', { name: 'Drop to Bed', exact: true });
      await waitForEnabledState(dropToBedButton, true, STEP_TIMEOUT_MS);
      await dropToBedButton.click();
      await verifyVersionEntry(alicePage, 6, 'Manual', true);
      await waitForDimensions(alicePage, M11_BOX_DIMENSIONS);
      await waitForEnabledState(dropToBedButton, false, STEP_TIMEOUT_MS);

      // Resize (mm) with aspect ratio locked scales 20×14×10 -> 30×21×15 mm.
      const resizeButton = toolbar.getByRole('button', { name: 'Resize (mm)', exact: true });
      await resizeButton.click();
      assert.equal(await resizeButton.getAttribute('aria-pressed'), 'true');
      const subbar = toolbar.locator('.edit3d-subbar');
      await subbar.getByLabel('Target X (mm)', { exact: true }).fill('30');
      assert.equal(await subbar.getByLabel('Target Y (mm)', { exact: true }).inputValue(), '21.0');
      assert.equal(await subbar.getByLabel('Target Z (mm)', { exact: true }).inputValue(), '15.0');
      await subbar.getByRole('button', { name: 'Apply', exact: true }).click();
      await verifyVersionEntry(alicePage, 7, 'Manual', true);
      await waitForDimensions(alicePage, M11_RESIZED_DIMENSIONS);
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      // Text Stamp: test Emboss/Deboss toggle and compile embossed text with bundled fonts.
      const stampButton = toolbar.getByRole('button', { name: 'Text Stamp', exact: true });
      await stampButton.click();
      assert.equal(await stampButton.getAttribute('aria-pressed'), 'true');
      const embossBtn = subbar.getByRole('button', { name: 'Emboss', exact: true });
      const debossBtn = subbar.getByRole('button', { name: 'Deboss', exact: true });
      assert.equal(await embossBtn.getAttribute('aria-pressed'), 'true');
      await debossBtn.click();
      assert.equal(await debossBtn.getAttribute('aria-pressed'), 'true');
      await embossBtn.click();
      assert.equal(await embossBtn.getAttribute('aria-pressed'), 'true');

      await subbar.getByLabel('Stamp label', { exact: true }).fill('M11');
      await subbar.getByRole('button', { name: 'Apply Stamp', exact: true }).click();
      await verifyVersionEntry(alicePage, 8, 'Manual', true);
      await waitForDimensions(alicePage, M11_STAMPED_DIMENSIONS);
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);
      const stampedStl = await downloadAndVerifyStl(alicePage);
      assert.ok(stampedStl.triangleCount > 12, `Text stamp must add text triangles, got ${stampedStl.triangleCount}`);

      // Close 3D Edit before testing Section slicer and Camera Snap views.
      await edit3dButton.click();
      assert.equal(await edit3dButton.getAttribute('aria-pressed'), 'false');

      const sectionButton = alicePage.locator('.model-preview-actions').getByRole('button', { name: 'Section', exact: true });
      const frameBeforeSection = await captureWebGlDataUrl(alicePage);
      await sectionButton.click();
      assert.equal(await sectionButton.getAttribute('aria-pressed'), 'true');
      const sectionBar = alicePage.locator('.model-preview-section-bar');
      await sectionBar.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await sectionBar.locator('.model-preview-section-slider').fill('6');
      await waitForVisibleText(sectionBar.locator('.model-preview-section-readout'), '6.0 / 16.2 mm', STEP_TIMEOUT_MS);
      const frameWithSection = await captureWebGlDataUrl(alicePage);
      assert.notEqual(
        frameWithSection,
        frameBeforeSection,
        'Enabling Section Z cross-section slider must visually clip the 3D mesh',
      );
      await sectionBar.locator('.model-preview-section-close').click();
      assert.equal(await sectionButton.getAttribute('aria-pressed'), 'false');

      const cameraStrip = alicePage.locator('.model-preview-camera-strip');
      await cameraStrip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      assert.equal(await cameraStrip.getByRole('button', { name: 'Iso', exact: true }).getAttribute('aria-pressed'), 'true');
      for (const presetLabel of ['Top', 'Front', 'Side', 'Iso']) {
        const presetButton = cameraStrip.getByRole('button', { name: presetLabel, exact: true });
        await presetButton.click();
        assert.equal(
          await presetButton.getAttribute('aria-pressed'),
          'true',
          `Camera preset ${presetLabel} must activate`,
        );
      }
    },
  );

  await tracker.run(
    'M11: Restore branch badge (`from v2`) & Version Diff (`Compare`) modal + Escape close',
    async () => {
      await versionItem(alicePage, 2).getByRole('button', { name: 'Restore', exact: true }).click();
      await verifyVersionEntry(alicePage, 9, 'Restore', true);
      await waitForVisibleText(versionItem(alicePage, 9).locator('.version-branch-badge'), 'from v2', STEP_TIMEOUT_MS);
      await waitForDimensions(alicePage, M11_CUSTOMIZER_BASE_DIMENSIONS);

      await versionItem(alicePage, 8).getByRole('button', { name: 'Compare', exact: true }).click();
      const diffDialog = alicePage.getByRole('dialog', { name: /Compare v8 → v9/ });
      await diffDialog.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      const diffScroll = diffDialog.locator('.version-diff-scroll');
      await diffScroll.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      assert.equal(await diffScroll.getAttribute('tabindex'), '0', 'Diff scroll region must be keyboard scrollable (tabIndex=0)');
      assert.ok((await diffDialog.locator('.version-diff-line-add').count()) > 0, 'Diff modal must show added (+) lines');
      assert.ok((await diffDialog.locator('.version-diff-line-remove').count()) > 0, 'Diff modal must show removed (-) lines');

      await saveScreenshot(alicePage, 'm11-03-diff-modal-dark.png');

      await alicePage.keyboard.press('Escape');
      await diffDialog.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
    },
  );

  await tracker.run(
    'M11: Real in-browser BOSL2 (/libraries/bosl2.zip) & MCAD compilation + Light & Mobile screenshots',
    async () => {
      let bosl2Status: number | null = null;
      const onResponse = (response: Response): void => {
        if (response.url().endsWith('/libraries/bosl2.zip')) {
          bosl2Status = response.status();
        }
      };
      const aliceBrowserContext = alicePage.context();
      aliceBrowserContext.on('response', onResponse);
      try {
        await saveCodeInEditor(alicePage, M11_BOSL2_SCAD, 'include <BOSL2/std.scad>');
        await verifyVersionEntry(alicePage, 10, 'Manual', true);
        await waitForDimensions(alicePage, M11_BOSL2_DIMENSIONS);
      } finally {
        aliceBrowserContext.off('response', onResponse);
      }

      assert.equal(bosl2Status, 200, `Expected openscadWorker to fetch /libraries/bosl2.zip with HTTP 200, got ${String(bosl2Status)}`);
      await assertAbsent(alicePage.locator('.model-preview-error'), 'BOSL2 compilation must succeed with 0 errors');
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);
      await captureWebGlDataUrl(alicePage);
      await saveScreenshot(alicePage, 'm11-04-bosl2-studio-dark.png');

      // Toggle back to Light mode and capture matching BOSL2 light studio screenshot.
      const themeToggle = alicePage.locator('button.navbar-theme-toggle');
      await themeToggle.click();
      assert.equal(await readDocumentTheme(alicePage), 'light', 'Theme toggle must return to light mode');
      await captureWebGlDataUrl(alicePage);
      await saveScreenshot(alicePage, 'm11-05-bosl2-studio-light.png');

      // Compile MCAD gear via @lofcz/openscad-wasm/mcad lazy loader.
      await saveCodeInEditor(alicePage, M11_MCAD_SCAD, 'use <MCAD/gears.scad>;');
      await verifyVersionEntry(alicePage, 11, 'Manual', true);
      await waitForDimensionsMatch(alicePage, /^[1-9]\d*\.\d × [1-9]\d*\.\d × 6\.0 mm$/);
      await assertAbsent(alicePage.locator('.model-preview-error'), 'MCAD compilation must succeed with 0 errors');
      await waitForVisibleText(alicePage.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      // Switch back to Dark mode at mobile viewport (390×844), audit overflow & capture screenshot.
      await themeToggle.click();
      assert.equal(await readDocumentTheme(alicePage), 'dark', 'Theme toggle must re-enter dark mode');
      await alicePage.setViewportSize(NARROW_VIEWPORT);
      await captureWebGlDataUrl(alicePage);
      await auditPageLayout(
        {
          label: 'alice m11 mobile dark studio',
          page: alicePage,
          path: `/projects/${m11ProjectId}`,
          waitUntilReady: async () => {},
        },
        'narrow 390×844',
      );
      await saveScreenshot(alicePage, 'm11-06-mobile-dark.png');
    },
  );
}

// Journey 12: Milestone 12 — Organic 3D Mesh Settings (presets, self-hosted
// keyless Test Connection, Meshy API keyed Test Connection & Remove Key),
// Studio Parametric CAD / Organic 3D mode toggle with state preservation,
// Self-Hosted Text-to-3D & Image-to-3D STL generation, and Meshy API remote
// .glb -> browser STL conversion, WebGL render & mobile zero-overflow audit.
async function runM12Journey(
  tracker: FailureTracker,
  page: Page,
  baseUrl: string,
  meshServer: MockMeshServer,
): Promise<void> {
  const meshCard = page.locator('section.mesh-settings-card');
  const providerSelect = meshCard.locator('#mesh-settings-provider');
  const baseUrlInput = meshCard.locator('#mesh-settings-base-url');
  const apiKeyInput = meshCard.locator('#mesh-settings-api-key');
  const saveButton = meshCard.getByRole('button', { name: 'Save Settings' });
  const testButton = meshCard.getByRole('button', { name: 'Test Connection' });
  const statusNote = meshCard.locator('p.action-note');
  const keyBadge = meshCard.locator('.key-badge');
  const presetNote = meshCard.locator('.preset-note');

  await tracker.run(
    'M12: Organic 3D Mesh Settings presets, keyless self-hosted save, Test Connection & screenshot',
    async () => {
      await page.setViewportSize(DESKTOP_VIEWPORT);
      await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
      await meshCard.getByRole('heading', { name: 'Organic 3D Mesh Provider' }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });

      if ((await readDocumentTheme(page)) === 'dark') {
        await page.locator('button.navbar-theme-toggle').click();
        assert.equal(await readDocumentTheme(page), 'light', 'Switch back to light theme for M12 captures');
      }

      const meshyPreset = meshCard.getByRole('button', { name: 'Meshy API', exact: true });
      const tripoPreset = meshCard.getByRole('button', { name: 'Tripo3D API', exact: true });
      const selfHostedPreset = meshCard.getByRole('button', {
        name: 'Self-Hosted (Hunyuan3D)',
        exact: true,
      });
      await meshyPreset.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await tripoPreset.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await selfHostedPreset.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

      await meshyPreset.click();
      assert.equal(await providerSelect.inputValue(), 'meshy');
      assert.equal(await baseUrlInput.inputValue(), M12_MESHY_PRESET_URL);
      await waitForVisibleText(presetNote, 'meshy.ai', STEP_TIMEOUT_MS);

      await tripoPreset.click();
      assert.equal(await providerSelect.inputValue(), 'tripo');
      assert.equal(await baseUrlInput.inputValue(), M12_TRIPO_PRESET_URL);
      await waitForVisibleText(presetNote, 'platform.tripo3d.ai', STEP_TIMEOUT_MS);

      await selfHostedPreset.click();
      assert.equal(await providerSelect.inputValue(), 'self_hosted');
      assert.equal(await baseUrlInput.inputValue(), M12_SELF_HOSTED_PRESET_URL);
      await waitForVisibleText(presetNote, 'ssh -L 8085:127.0.0.1:8085', STEP_TIMEOUT_MS);

      await baseUrlInput.fill(meshServer.baseUrl());
      await apiKeyInput.fill('');
      await saveButton.click();
      await waitForVisibleText(statusNote, 'Organic 3D provider settings saved.', STEP_TIMEOUT_MS);

      await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
      await testButton.click();
      await waitForVisibleText(statusNote, M12_SELF_HOSTED_GPU, STEP_TIMEOUT_MS);

      await saveScreenshot(page, 'm12-01-settings-mesh-provider.png');
    },
  );

  const organicProjectId = await tracker.run(
    'M12: Studio Parametric/Organic mode toggle preserves prompt & Self-Hosted Text-to-3D + Image-to-3D',
    async () => {
      await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
      await page.waitForURL(`${baseUrl}/`, { timeout: STEP_TIMEOUT_MS });
      await page.getByLabel('New project title').fill(M12_PROJECT_TITLE);
      await page.getByRole('button', { name: 'New Project' }).click();
      await page.waitForURL(/\/projects\/\d+$/, { timeout: STEP_TIMEOUT_MS });
      await page.getByRole('heading', { name: M12_PROJECT_TITLE }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });
      await waitForDimensions(page, STARTER_DIMENSIONS);
      const projectId = extractProjectIdFromUrl(page.url());

      const pngBytes = await createContrastPng(page);
      await page.locator('input.image-panel-file-input').setInputFiles({
        name: M12_REFERENCE_FILENAME,
        mimeType: 'image/png',
        buffer: pngBytes,
      });
      await imageItem(page, M12_REFERENCE_FILENAME).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });

      const parametricTab = page.locator('#prompt-tab-parametric');
      const organicTab = page.locator('#prompt-tab-organic');
      const organicPanel = page.locator('#prompt-panel-organic');
      const organicPrompt = page.locator('#organic-mesh-prompt');
      const organicRefSelect = page.locator('#organic-mesh-reference-image');
      const generateMeshButton = organicPanel.getByRole('button', { name: 'Generate 3D Mesh' });

      await organicTab.click();
      assert.equal(await organicTab.getAttribute('aria-selected'), 'true');
      assert.equal(await parametricTab.getAttribute('aria-selected'), 'false');

      await organicPrompt.fill(M12_SELF_HOSTED_PROMPT);
      await parametricTab.click();
      assert.equal(await parametricTab.getAttribute('aria-selected'), 'true');
      await organicTab.click();
      assert.equal(await organicTab.getAttribute('aria-selected'), 'true');
      assert.equal(
        await organicPrompt.inputValue(),
        M12_SELF_HOSTED_PROMPT,
        'Switching between Parametric CAD and Organic 3D must preserve the Organic 3D prompt',
      );

      // Self-Hosted Text-to-3D
      meshServer.takeSelfHostedRequests();
      await waitForEnabledState(generateMeshButton, true, STEP_TIMEOUT_MS);
      await generateMeshButton.click();

      await verifyVersionEntry(page, 2, 'AI', true);
      await waitForVisibleText(
        versionItem(page, 2).locator('.version-prompt'),
        M12_SELF_HOSTED_PROMPT,
        STEP_TIMEOUT_MS,
      );
      await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
      await waitForVisibleText(page.locator('.cm-content'), '.stl")', STEP_TIMEOUT_MS);
      await waitForDimensions(page, M12_SELF_HOSTED_DIMENSIONS);
      await waitForVisibleText(page.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      const cadTab = page.getByRole('tab', { name: /CAD Files/ });
      await waitForVisibleText(cadTab, 'CAD Files (1)', STEP_TIMEOUT_MS);
      await cadTab.click();
      await cadItem(page, M12_SELF_HOSTED_FILENAME).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });

      const textRequests = meshServer.takeSelfHostedRequests();
      assert.equal(textRequests.length, 1, 'Self-hosted Text-to-3D must send one /generate request');
      assert.equal(textRequests[0].prompt, M12_SELF_HOSTED_PROMPT);
      assert.equal(textRequests[0].imageDataUrl, null);
      assert.equal(textRequests[0].authorization, null);

      await captureWebGlDataUrl(page);
      await saveScreenshot(page, 'm12-02-organic-self-hosted-studio.png');

      // Self-Hosted Image-to-3D using the uploaded project image
      await organicRefSelect.selectOption({ label: M12_REFERENCE_FILENAME });
      assert.equal(await organicPrompt.inputValue(), '', 'Organic prompt must clear after generation');
      await waitForEnabledState(generateMeshButton, true, STEP_TIMEOUT_MS);
      await generateMeshButton.click();

      await verifyVersionEntry(page, 3, 'AI', true);
      await waitForVisibleText(cadTab, 'CAD Files (2)', STEP_TIMEOUT_MS);
      await waitForDimensions(page, M12_SELF_HOSTED_DIMENSIONS);
      await waitForVisibleText(page.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      const imageRequests = meshServer.takeSelfHostedRequests();
      assert.equal(imageRequests.length, 1, 'Self-hosted Image-to-3D must send one /generate request');
      assert.ok(
        imageRequests[0].imageDataUrl !== null && imageRequests[0].imageDataUrl.startsWith('data:image/png;base64,'),
        `Self-hosted Image-to-3D must send a data:image/png;base64,... payload, got ${String(imageRequests[0].imageDataUrl).slice(0, 40)}`,
      );
      verifyPngBytes(
        Buffer.from(imageRequests[0].imageDataUrl.slice('data:image/png;base64,'.length), 'base64'),
        'Self-hosted Image-to-3D imageDataUrl',
      );

      return projectId;
    },
  );

  await tracker.run(
    'M12: Meshy API Settings, remote .glb -> client STL conversion, WebGL render & mobile audit',
    async () => {
      await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
      await meshCard.getByRole('heading', { name: 'Organic 3D Mesh Provider' }).waitFor({
        state: 'visible',
        timeout: STEP_TIMEOUT_MS,
      });

      await meshCard.getByRole('button', { name: 'Meshy API', exact: true }).click();
      assert.equal(await providerSelect.inputValue(), 'meshy');
      await baseUrlInput.fill(meshServer.baseUrl());
      await apiKeyInput.fill(M12_MESHY_API_KEY);
      await saveButton.click();

      await waitForVisibleText(statusNote, 'Organic 3D provider settings saved.', STEP_TIMEOUT_MS);
      await waitForVisibleText(keyBadge, 'Saved (ends in ••••9999)', STEP_TIMEOUT_MS);
      assert.equal(await apiKeyInput.inputValue(), '', 'Mesh API key input must clear after save');

      const summaryResponse = await page.request.get(`${baseUrl}/api/settings/mesh-ai`);
      const summaryText = await summaryResponse.text();
      assert.ok(
        !summaryText.includes(M12_MESHY_API_KEY),
        'GET /api/settings/mesh-ai must never return plaintext API key',
      );

      meshServer.takeMeshySummary();
      await waitForEnabledState(testButton, true, STEP_TIMEOUT_MS);
      await testButton.click();
      await waitForVisibleText(statusNote, 'Connected to Meshy API', STEP_TIMEOUT_MS);
      assert.equal(meshServer.takeMeshySummary().testCount, 1, 'Meshy Test Connection must hit /openapi/v2/text-to-3d?page_size=1');

      await page.goto(`${baseUrl}/projects/${organicProjectId}`, { waitUntil: 'domcontentloaded' });
      await waitForDimensions(page, M12_SELF_HOSTED_DIMENSIONS);

      await page.locator('#prompt-tab-organic').click();
      await page.locator('#organic-mesh-prompt').fill(M12_MESHY_PROMPT);
      const generateMeshButton = page.locator('#prompt-panel-organic').getByRole('button', {
        name: 'Generate 3D Mesh',
      });

      meshServer.takeMeshySummary();
      await waitForEnabledState(generateMeshButton, true, STEP_TIMEOUT_MS);
      await generateMeshButton.click();

      await verifyVersionEntry(page, 4, 'CAD Import', true);
      await waitForVisibleText(
        versionItem(page, 4).locator('.version-prompt'),
        M12_MESHY_PROMPT,
        STEP_TIMEOUT_MS,
      );
      await waitForVisibleText(page.locator('.cm-content'), 'import("cad_', STEP_TIMEOUT_MS);
      await waitForDimensions(page, M12_MESHY_DIMENSIONS);
      await waitForVisibleText(page.locator('.model-preview-mesh-badge-ok'), 'Watertight', STEP_TIMEOUT_MS);

      const cadTab = page.getByRole('tab', { name: /CAD Files/ });
      await waitForVisibleText(cadTab, 'CAD Files (3)', STEP_TIMEOUT_MS);
      await cadTab.click();
      const glbRow = cadItem(page, M12_MESHY_FILENAME);
      await glbRow.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      await waitForVisibleText(glbRow.locator('.cad-format-badge'), 'GLB → STL', STEP_TIMEOUT_MS);

      const meshySummary = meshServer.takeMeshySummary();
      assert.deepEqual(meshySummary.createPrompts, [M12_MESHY_PROMPT]);
      assert.ok(meshySummary.pollCount >= 1, 'Meshy generation must poll task status');
      assert.equal(meshySummary.downloadCount, 1, 'Meshy generation must download the GLB once');
      assert.deepEqual(
        meshySummary.downloadAuthorizations,
        [null],
        'Meshy GLB download must never forward the Authorization header',
      );

      await captureWebGlDataUrl(page);
      await saveScreenshot(page, 'm12-03-organic-meshy-glb-studio.png');

      await page.setViewportSize(NARROW_VIEWPORT);
      await captureWebGlDataUrl(page);
      await auditPageLayout(
        {
          label: 'alice m12 organic studio mobile',
          page,
          path: `/projects/${organicProjectId}`,
          waitUntilReady: async () => {},
        },
        'narrow 390×844',
      );
    },
  );

  await tracker.run(
    'M12: Mobile /settings overflow audit, screenshot & Remove Key on Organic 3D provider',
    async () => {
      await page.setViewportSize(NARROW_VIEWPORT);
      await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
      await waitForVisibleText(keyBadge, 'Saved (ends in ••••9999)', STEP_TIMEOUT_MS);

      await auditPageLayout(
        {
          label: 'alice m12 settings mobile',
          page,
          path: '/settings',
          waitUntilReady: async () => {},
        },
        'narrow 390×844',
      );
      await saveScreenshot(page, 'm12-04-settings-mobile.png');

      page.once('dialog', (dialog) => {
        assert.ok(
          dialog.message().includes('Remove the stored organic 3D API key'),
          `Unexpected remove key dialog: ${dialog.message()}`,
        );
        void dialog.accept();
      });
      await meshCard.getByRole('button', { name: 'Remove Key' }).click();
      await waitForVisibleText(statusNote, 'Organic 3D API key removed.', STEP_TIMEOUT_MS);
      await keyBadge.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });

      const afterDeleteResponse = await page.request.get(`${baseUrl}/api/settings/mesh-ai`);
      const afterDelete = (await afterDeleteResponse.json()) as {
        settings: { hasKey: boolean; keyLast4: string | null } | null;
      };
      assert.ok(afterDelete.settings !== null, 'Mesh provider settings row must remain after removing key');
      assert.equal(afterDelete.settings.hasKey, false);
      assert.equal(afterDelete.settings.keyLast4, null);
    },
  );
}

async function runE2eSuite(): Promise<void> {
  const pool = await setupTestDatabase();
  const llm = new MockLlmServer();
  const meshServer = new MockMeshServer();
  let llmStarted = false;
  let meshStarted = false;
  let expressServer: http.Server | null = null;
  let viteServer: ViteDevServer | null = null;
  let browser: Browser | null = null;
  let aliceContext: BrowserContext | null = null;
  let bobContext: BrowserContext | null = null;

  try {
    await resetDatabase(pool);
    await llm.start();
    llmStarted = true;
    await meshServer.start();
    meshStarted = true;

    const api = await startExpressServer(createTestApp(pool));
    expressServer = api.server;
    const vite = await startViteServer(api.port);
    viteServer = vite.viteServer;
    const baseUrl = vite.baseUrl;

    browser = await chromium.launch({
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
    });
    const tracker = new FailureTracker();

    aliceContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT, acceptDownloads: true });
    await aliceContext.grantPermissions(['clipboard-write', 'clipboard-read'], { origin: baseUrl });
    const alicePage = await aliceContext.newPage();
    attachPageMonitors(alicePage, tracker, 'alice_e2e');

    console.log('Journey 1: Auth & Dashboard');
    await runAuthJourney(tracker, alicePage, baseUrl);
    console.log('Journey 2: Project creation, manual edit & restore');
    const aliceProjectId = await runVersionJourney(tracker, alicePage, baseUrl);
    console.log('Journey 3: Images, canvas editor & lithophane');
    await runImageJourney(tracker, alicePage, baseUrl);
    console.log('Journey 4: AI Settings & Test Connection');
    await runSettingsJourney(tracker, alicePage, baseUrl, llm);
    console.log('Journey 5: Multimodal AI generation');
    await runAiJourney(tracker, alicePage, baseUrl, llm, aliceProjectId);
    console.log('Journey 6: CAD upload, STL conversion, OpenCASCADE WASM & AI CSG');
    const cadResult = await runCadJourney(tracker, alicePage, baseUrl, llm);
    console.log('Journey 7: Publish, Explore & second-user remixes (lithophane + CAD)');
    await runPublishJourney(tracker, alicePage, baseUrl);

    bobContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT, acceptDownloads: true });
    const bobPage = await bobContext.newPage();
    attachPageMonitors(bobPage, tracker, 'bob_e2e');
    const remixes = await runSecondUserJourney(
      tracker,
      bobPage,
      baseUrl,
      aliceProjectId,
      cadResult.objCadAssetId,
    );

    console.log('Journey 8: M8 3D tools, Customize sliders, multi-color Laser Pointer & AI Usage');
    const m8ProjectId = await runM8ToolsJourney(tracker, alicePage, baseUrl, llm);

    console.log('Journey 9: Responsive, mobile CAD, mobile Customize & console cleanliness audit');
    await runResponsiveAudit(
      tracker,
      baseUrl,
      buildAuditTargets(
        alicePage,
        bobPage,
        aliceProjectId,
        m8ProjectId,
        remixes.lithophaneRemixProjectId,
        remixes.cadRemixProjectId,
      ),
    );
    await runMobileCadAudit(tracker, alicePage, baseUrl, aliceProjectId);
    await runMobileCustomizeAudit(tracker, alicePage, baseUrl, m8ProjectId);

    console.log('Journey 10: M9 Quick Start Bar, Overhangs/Floating, 3D Ruler, Multi-Format Export & Mobile Audit');
    await runM9Journey(tracker, alicePage, baseUrl);

    console.log('Journey 11: M10 + M11 Full Studio, BOSL2/MCAD, Dark Mode & Accessibility');
    await runM11Journey(tracker, alicePage, bobPage, baseUrl);

    console.log('Journey 12: M12 Organic 3D Mesh Settings & Studio Generation');
    await runM12Journey(tracker, alicePage, baseUrl, meshServer);

    assert.deepEqual(llm.takeRequests(), [], 'No unexpected LLM requests may be sent');
    assert.deepEqual(meshServer.takeSelfHostedRequests(), [], 'No unexpected self-hosted mesh requests may be sent');
    tracker.throwIfFailed();
    console.log('Playwright full-workflow browser E2E suite passed (12 journeys).');
  } finally {
    if (bobContext !== null) {
      await bobContext.close();
    }
    if (aliceContext !== null) {
      await aliceContext.close();
    }
    if (browser !== null) {
      await browser.close();
    }
    if (viteServer !== null) {
      await viteServer.close();
    }
    if (expressServer !== null) {
      await closeHttpServer(expressServer);
    }
    if (meshStarted) {
      await meshServer.stop();
    }
    if (llmStarted) {
      await llm.stop();
    }
    await pool.end();
  }
}

runE2eSuite().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
