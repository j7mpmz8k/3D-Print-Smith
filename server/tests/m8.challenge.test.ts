import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { ImageCanvasSession } from '../../client/src/lib/imageCanvasSession';
import {
  analyzeMeshIslands,
  buildIslandHighlightGeometry,
  exportGeometryWithoutIsland,
} from '../../client/src/lib/meshIslands';
import {
  extractScadParameters,
  updateScadParameter,
} from '../../client/src/lib/scadParams';
import {
  applyScadPlaneCut,
  applyScadRotate,
  applyScadScale,
} from '../../client/src/lib/scadTransforms';
import { computeStlPrintStats } from '../../client/src/lib/stlPrintStats';
import { ScadParser } from '../services/scadParser';
import {
  createTestApp,
  createTestAppWithAi,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'm8-challenge-pass';
const TEST_AI_TIMEOUT_MS = 180000;
const BASE_URL = 'https://llm.example.com/v1';
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const MODEL = 'printsmith-m8-audit';
const API_KEY = 'sk-m8-audit-secret-9999';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

interface AiRequestRow {
  status: string;
  raw_response: string | null;
  error_message: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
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

interface RasterSurface {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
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
  assert.ok((response.body.error as string).length > 0);
  assert.equal(response.text.includes('    at '), false, 'must not leak stack trace');
  assert.equal(response.text.includes('SELECT '), false, 'must not leak SQL');
  assert.equal(response.text.includes('INSERT '), false, 'must not leak SQL');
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

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildHeaderPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IEND', Buffer.alloc(0))]);
}

function buildMinimalWebp(): Buffer {
  const vp8l = Buffer.from([0x2f, 0x0f, 0xc0, 0x03, 0x00]);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8L', 0, 'ascii');
  chunkHeader.writeUInt32LE(vp8l.length, 4);
  const riffBody = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, vp8l, Buffer.from([0])]);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(riffBody.length, 4);
  return Buffer.concat([riffHeader, riffBody]);
}

function stubHttpRaw(
  responder: (
    endpoint: string,
    payload: unknown,
    init: RequestInit | undefined,
  ) => Promise<Response> | Response,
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
    return Promise.resolve(responder(endpoint, parsedPayload, init));
  };
  return fetchFn;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function countAiRequests(pool: Pool, projectId: number): Promise<number> {
  const result = await pool.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM ai_requests WHERE project_id = $1',
    [projectId],
  );
  return Number(result.rows[0].count);
}

async function compileScadWithFiles(
  scadCode: string,
  extraFiles: Record<string, string>,
): Promise<THREE.BufferGeometry> {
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

  for (const [path, contents] of Object.entries(extraFiles)) {
    instance.FS.writeFile(path, contents);
  }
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

async function compileScadToGeometry(scadCode: string): Promise<THREE.BufferGeometry> {
  return compileScadWithFiles(scadCode, {});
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

function containsControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function parseColorRgb(style: string): [number, number, number] {
  if (style === '#ffffff') {
    return [255, 255, 255];
  }
  return [0, 0, 0];
}

// Minimal pixel-accurate 2D raster canvas shim so ImageCanvasSession can be
// exercised through its public methods inside Node's test runner without jsdom.
class FakeRasterCanvas implements RasterSurface {
  private _width = 300;
  private _height = 150;
  pixels: Uint8ClampedArray = new Uint8ClampedArray(300 * 150 * 4);

  get width(): number {
    return this._width;
  }

  set width(next: number) {
    this._width = Math.max(0, Math.floor(next));
    this.pixels = new Uint8ClampedArray(this._width * this._height * 4);
  }

  get height(): number {
    return this._height;
  }

  set height(next: number) {
    this._height = Math.max(0, Math.floor(next));
    this.pixels = new Uint8ClampedArray(this._width * this._height * 4);
  }

  getContext(contextId: string): unknown {
    if (contextId !== '2d') {
      return null;
    }
    return new FakeRasterContext2D(this);
  }

  toBlob(callback: (blob: Blob | null) => void, mimeType: string): void {
    const pngBytes = buildHeaderPng(Math.max(1, this._width), Math.max(1, this._height));
    callback(new Blob([new Uint8Array(pngBytes)], { type: mimeType }));
  }
}

class FakeRasterContext2D {
  private canvas: FakeRasterCanvas;
  globalCompositeOperation = 'source-over';
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  filter = 'none';
  private arcCenter: { x: number; y: number; r: number } | null = null;
  private segment: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private movePoint: { x: number; y: number } | null = null;

  constructor(canvas: FakeRasterCanvas) {
    this.canvas = canvas;
  }

  setTransform(): void {
    // Identity transform reset (no-op for direct pixel buffer).
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.canvas.width, Math.ceil(x + w));
    const y1 = Math.min(this.canvas.height, Math.ceil(y + h));
    let py = y0;
    while (py < y1) {
      let px = x0;
      while (px < x1) {
        const off = (py * this.canvas.width + px) * 4;
        this.canvas.pixels[off] = 0;
        this.canvas.pixels[off + 1] = 0;
        this.canvas.pixels[off + 2] = 0;
        this.canvas.pixels[off + 3] = 0;
        px += 1;
      }
      py += 1;
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const [r, g, b] = parseColorRgb(this.fillStyle);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.canvas.width, Math.ceil(x + w));
    const y1 = Math.min(this.canvas.height, Math.ceil(y + h));
    let py = y0;
    while (py < y1) {
      let px = x0;
      while (px < x1) {
        this.paintPixel(px, py, r, g, b);
        px += 1;
      }
      py += 1;
    }
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): {
    width: number;
    height: number;
    data: Uint8ClampedArray;
  } {
    const out = new Uint8ClampedArray(sw * sh * 4);
    let row = 0;
    while (row < sh) {
      let col = 0;
      while (col < sw) {
        const srcX = sx + col;
        const srcY = sy + row;
        if (srcX >= 0 && srcX < this.canvas.width && srcY >= 0 && srcY < this.canvas.height) {
          const srcOff = (srcY * this.canvas.width + srcX) * 4;
          const dstOff = (row * sw + col) * 4;
          out[dstOff] = this.canvas.pixels[srcOff];
          out[dstOff + 1] = this.canvas.pixels[srcOff + 1];
          out[dstOff + 2] = this.canvas.pixels[srcOff + 2];
          out[dstOff + 3] = this.canvas.pixels[srcOff + 3];
        }
        col += 1;
      }
      row += 1;
    }
    return { width: sw, height: sh, data: out };
  }

  putImageData(imageData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number): void {
    let row = 0;
    while (row < imageData.height) {
      let col = 0;
      while (col < imageData.width) {
        const dstX = dx + col;
        const dstY = dy + row;
        if (dstX >= 0 && dstX < this.canvas.width && dstY >= 0 && dstY < this.canvas.height) {
          const srcOff = (row * imageData.width + col) * 4;
          const dstOff = (dstY * this.canvas.width + dstX) * 4;
          this.canvas.pixels[dstOff] = imageData.data[srcOff];
          this.canvas.pixels[dstOff + 1] = imageData.data[srcOff + 1];
          this.canvas.pixels[dstOff + 2] = imageData.data[srcOff + 2];
          this.canvas.pixels[dstOff + 3] = imageData.data[srcOff + 3];
        }
        col += 1;
      }
      row += 1;
    }
  }

  drawImage(source: RasterSurface, ...coords: number[]): void {
    let sx = 0;
    let sy = 0;
    let sw = source.width;
    let sh = source.height;
    let dx = coords[0];
    let dy = coords[1];
    let dw = coords.length >= 3 ? coords[2] : source.width;
    let dh = coords.length >= 4 ? coords[3] : source.height;

    if (coords.length >= 8) {
      sx = coords[0];
      sy = coords[1];
      sw = coords[2];
      sh = coords[3];
      dx = coords[4];
      dy = coords[5];
      dw = coords[6];
      dh = coords[7];
    }

    let row = 0;
    while (row < dh) {
      let col = 0;
      while (col < dw) {
        const srcX = Math.min(source.width - 1, Math.max(0, Math.floor(sx + (col * sw) / dw)));
        const srcY = Math.min(source.height - 1, Math.max(0, Math.floor(sy + (row * sh) / dh)));
        const dstX = Math.floor(dx + col);
        const dstY = Math.floor(dy + row);
        if (dstX >= 0 && dstX < this.canvas.width && dstY >= 0 && dstY < this.canvas.height) {
          const srcOff = (srcY * source.width + srcX) * 4;
          const dstOff = (dstY * this.canvas.width + dstX) * 4;
          const alpha = source.pixels[srcOff + 3];
          if (alpha > 0) {
            this.canvas.pixels[dstOff] = source.pixels[srcOff];
            this.canvas.pixels[dstOff + 1] = source.pixels[srcOff + 1];
            this.canvas.pixels[dstOff + 2] = source.pixels[srcOff + 2];
            this.canvas.pixels[dstOff + 3] = alpha;
          }
        }
        col += 1;
      }
      row += 1;
    }
  }

  beginPath(): void {
    this.arcCenter = null;
    this.segment = null;
    this.movePoint = null;
  }

  arc(x: number, y: number, radius: number): void {
    this.arcCenter = { x, y, r: radius };
  }

  moveTo(x: number, y: number): void {
    this.movePoint = { x, y };
  }

  lineTo(x: number, y: number): void {
    if (this.movePoint !== null) {
      this.segment = { x0: this.movePoint.x, y0: this.movePoint.y, x1: x, y1: y };
    }
  }

  fill(): void {
    if (this.arcCenter === null) {
      return;
    }
    const { x, y, r } = this.arcCenter;
    const [cr, cg, cb] = parseColorRgb(this.fillStyle);
    const rSq = r * r;
    let py = Math.max(0, Math.floor(y - r));
    const maxY = Math.min(this.canvas.height - 1, Math.ceil(y + r));
    const maxX = Math.min(this.canvas.width - 1, Math.ceil(x + r));
    while (py <= maxY) {
      let px = Math.max(0, Math.floor(x - r));
      while (px <= maxX) {
        const dx = px + 0.5 - x;
        const dy = py + 0.5 - y;
        if (dx * dx + dy * dy <= rSq) {
          this.paintPixel(px, py, cr, cg, cb);
        }
        px += 1;
      }
      py += 1;
    }
  }

  stroke(): void {
    if (this.segment === null) {
      return;
    }
    const { x0, y0, x1, y1 } = this.segment;
    const radius = this.lineWidth / 2;
    const [cr, cg, cb] = parseColorRgb(this.strokeStyle);
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
    let step = 0;
    while (step <= steps) {
      const t = step / steps;
      this.arcCenter = { x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t, r: radius };
      this.fillStyle = `rgb(${cr},${cg},${cb})`;
      if (cr === 255 && cg === 255 && cb === 255) {
        this.fillStyle = '#ffffff';
      } else {
        this.fillStyle = '#000000';
      }
      this.fill();
      step += 1;
    }
  }

  private paintPixel(px: number, py: number, r: number, g: number, b: number): void {
    const off = (py * this.canvas.width + px) * 4;
    if (this.globalCompositeOperation === 'destination-out') {
      this.canvas.pixels[off] = 0;
      this.canvas.pixels[off + 1] = 0;
      this.canvas.pixels[off + 2] = 0;
      this.canvas.pixels[off + 3] = 0;
      return;
    }
    this.canvas.pixels[off] = r;
    this.canvas.pixels[off + 1] = g;
    this.canvas.pixels[off + 2] = b;
    this.canvas.pixels[off + 3] = 255;
  }
}

class FakeHTMLImageElement {}

async function withFakeCanvasDom<T>(fn: () => Promise<T> | T): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const hadDocument = 'document' in globals;
  const prevDocument = globals.document;
  const hadHtmlImage = 'HTMLImageElement' in globals;
  const prevHtmlImage = globals.HTMLImageElement;

  globals.HTMLImageElement = FakeHTMLImageElement;
  globals.document = {
    createElement(tag: string): unknown {
      if (tag === 'canvas') {
        return new FakeRasterCanvas();
      }
      throw new Error(`Unexpected createElement(${tag})`);
    },
  };

  try {
    return await fn();
  } finally {
    if (hadDocument) {
      globals.document = prevDocument;
    } else {
      delete globals.document;
    }
    if (hadHtmlImage) {
      globals.HTMLImageElement = prevHtmlImage;
    } else {
      delete globals.HTMLImageElement;
    }
  }
}

describe('Milestone 8 adversarial security & correctness challenge', () => {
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

  describe('1. Provider /models, /usage, secret redaction & token accounting', () => {
    it('enforces /models 2MB cap, redirect block, malformed-body 502, SSRF block, disconnect abort, and /usage BIGINT & malformed token safety', async () => {
      assertErrorJson(await request(app).get('/api/settings/ai/models'), 401);
      assertErrorJson(await request(app).get('/api/settings/ai/usage'), 401);

      const recorded: RecordedHttpCall[] = [];
      let mode = 'oversized';
      let sawAbort = false;
      let releaseHangingFetch: (() => void) | null = null;

      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw((_endpoint, _payload, init) => {
          switch (mode) {
            case 'oversized': {
              const hugeChunk = new Uint8Array(2 * 1024 * 1024 + 128).fill(0x61);
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(hugeChunk);
                  controller.close();
                },
              });
              return new Response(stream, { status: 200 });
            }
            case 'redirect':
              return Promise.reject(new TypeError('fetch failed: redirect mode is set to error'));
            case 'invalid_json':
              return new Response('{broken-json', { status: 200 });
            case 'non_array_data':
              return jsonResponse(200, { data: 'not-an-array' });
            case 'empty_ids':
              return jsonResponse(200, {
                models: [{ id: '' }, { id: '   ' }, { id: 'models/' }, null, 42, {}],
              });
            case 'hang_until_abort':
              return new Promise<Response>((_resolve, reject) => {
                const signal = init === undefined ? null : init.signal;
                if (signal !== undefined && signal !== null) {
                  signal.addEventListener('abort', () => {
                    sawAbort = true;
                    if (releaseHangingFetch !== null) {
                      releaseHangingFetch();
                    }
                    const abortErr = new Error('The operation was aborted');
                    abortErr.name = 'AbortError';
                    reject(abortErr);
                  });
                }
              });
            case 'malformed_usage':
              return jsonResponse(200, {
                choices: [
                  { message: { role: 'assistant', content: '```openscad\ncube(14);\n```' } },
                ],
                usage: {
                  prompt_tokens: -99,
                  completion_tokens: 3.1415,
                },
              });
            case 'huge_usage':
              return jsonResponse(200, {
                choices: [
                  { message: { role: 'assistant', content: '```openscad\ncube(16);\n```' } },
                ],
                usage: {
                  prompt_tokens: 9999999999999,
                  completion_tokens: '1234',
                },
              });
            default:
              return jsonResponse(200, { data: [] });
          }
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');

      // SSRF checks on PUT /api/settings/ai
      const ssrfUrls = [
        'http://169.254.169.254/v1',
        'http://metadata.google.internal/v1',
        'http://sub.metadata.google.internal./v1',
        'http://[fe80::1]/v1',
        'http://[fd00:ec2::254]/v1',
        'http://[::ffff:169.254.169.254]/v1',
      ];
      for (const badUrl of ssrfUrls) {
        const badRes = await alice
          .put('/api/settings/ai')
          .send({ baseUrl: badUrl, model: MODEL, apiKey: API_KEY });
        assertErrorJson(badRes, 400);
      }

      await configureAi(alice, GEMINI_BASE_URL, MODEL, API_KEY);

      mode = 'oversized';
      assertErrorJson(await alice.get('/api/settings/ai/models'), 502);

      mode = 'redirect';
      assertErrorJson(await alice.get('/api/settings/ai/models'), 502);

      mode = 'invalid_json';
      assertErrorJson(await alice.get('/api/settings/ai/models'), 502);

      mode = 'non_array_data';
      assertErrorJson(await alice.get('/api/settings/ai/models'), 502);

      mode = 'empty_ids';
      const emptyModelsRes = await alice.get('/api/settings/ai/models');
      assert.equal(emptyModelsRes.status, 200);
      assert.deepEqual(emptyModelsRes.body, { models: [] });

      // Even if user_ai_settings is tampered in DB to point at metadata IP, listModels blocks it
      await pool.query('UPDATE user_ai_settings SET base_url = $1', ['http://169.254.169.254/v1']);
      assertErrorJson(await alice.get('/api/settings/ai/models'), 400);
      await configureAi(alice, BASE_URL, MODEL, API_KEY);

      // Client disconnect on GET /api/settings/ai/models aborts upstream signal
      mode = 'hang_until_abort';
      const abortObserved = new Promise<void>((resolve) => {
        releaseHangingFetch = resolve;
      });
      const server = http.createServer(stubbedApp);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      try {
        const port = (server.address() as AddressInfo).port;
        const loginReq = await request(stubbedApp)
          .post('/api/auth/login')
          .send({ username: 'alice', password: VALID_PASSWORD });
        const rawCookie = loginReq.headers['set-cookie'];
        const cookieHeader = Array.isArray(rawCookie) ? rawCookie[0].split(';')[0] : '';

        const clientReq = http.get({
          host: '127.0.0.1',
          port,
          path: '/api/settings/ai/models',
          headers: { Cookie: cookieHeader },
        });
        clientReq.on('error', () => {
          // Expected socket reset after destroy().
        });
        setTimeout(() => {
          clientReq.destroy();
        }, 40);
        await abortObserved;
        assert.equal(sawAbort, true, 'disconnecting client must abort upstream /models fetch');
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }

      // Malformed & out-of-int32 token counts from LLM never crash INSERT or pollute sums
      const project = await createProject(alice, 'Usage Stress');
      mode = 'malformed_usage';
      const malformedRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Malformed token test' });
      assert.equal(malformedRes.status, 201);

      mode = 'huge_usage';
      const hugeRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Overflow token test' });
      assert.equal(hugeRes.status, 201);

      // BIGINT aggregate sum > INT32_MAX (3 * 1.5B = 4.5B) + 12 additional rows (> 10 cap)
      const userIdRow = await pool.query<{ user_id: number }>(
        'SELECT user_id FROM users WHERE username = $1',
        ['alice'],
      );
      const aliceUserId = userIdRow.rows[0].user_id;
      let idx = 0;
      while (idx < 12) {
        const promptTok = idx < 3 ? 1500000000 : 10;
        const compTok = idx < 3 ? 1000000000 : 5;
        await pool.query(
          `INSERT INTO ai_requests
             (user_id, project_id, version_id, prompt, model, status, raw_response, error_message, duration_ms, prompt_tokens, completion_tokens)
           VALUES ($1, $2, NULL, $3, $4, 'success', 'secret-raw', NULL, 55, $5, $6)`,
          [aliceUserId, project.projectId, `Prompt ${idx}`, MODEL, promptTok, compTok],
        );
        idx += 1;
      }

      const usageRes = await alice.get('/api/settings/ai/usage');
      assert.equal(usageRes.status, 200);
      const usage = usageRes.body.usage as AiUsageSummary;
      assert.equal(usage.totalRequests, 14);
      assert.equal(usage.successCount, 14);
      assert.equal(usage.errorCount, 0);
      assert.equal(usage.totalPromptTokens, 4500000090);
      assert.equal(usage.totalCompletionTokens, 3000000045);
      assert.equal(usage.recent.length, 10);
      assert.equal(JSON.stringify(usage).includes('secret-raw'), false);
    });

    it('BUG probe: GET /api/settings/ai/models filters out unsaveable control-char / >200-char model IDs, trims Google models/ whitespace, sanitizes labels, and caps huge catalogs', async () => {
      const catalogEntries: unknown[] = [
        { id: 'bad\u0000model', displayName: 'Null Byte Model' },
        { id: 'ansi\u001b[31mmodel', displayName: 'ANSI Escape Model' },
        { id: 'x'.repeat(250), displayName: 'Overlong Unsaveable ID' },
        { id: 'models/  gemini-2.5-pro  ', displayName: 'Gemini\u0007 2.5 Pro' },
      ];
      let idx = 0;
      while (idx < 1500) {
        catalogEntries.push({
          id: `models/gemini-exp-${String(idx).padStart(4, '0')}`,
          displayName: `${'L'.repeat(300)}-${idx}`,
        });
        idx += 1;
      }

      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw(() => jsonResponse(200, { data: catalogEntries }), recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, GEMINI_BASE_URL, 'gemini-2.5-flash', API_KEY);

      const response = await alice.get('/api/settings/ai/models');
      assert.equal(response.status, 200);
      const models = response.body.models as AiModelOption[];

      assert.ok(models.length > 0 && models.length <= 1000, `expected bounded catalog <= 1000, got ${models.length}`);

      let foundTrimmedGemini = false;
      for (const option of models) {
        assert.equal(option.id, option.id.trim(), `model id "${option.id}" must be trimmed`);
        assert.ok(
          option.id.length >= 1 && option.id.length <= 200,
          `model id length ${option.id.length} must fit PUT /api/settings/ai <= 200 limit`,
        );
        assert.equal(
          containsControlChar(option.id),
          false,
          `model id "${option.id}" must not contain control characters`,
        );
        assert.equal(
          containsControlChar(option.label),
          false,
          'model label must not contain control characters',
        );
        assert.ok(option.label.length <= 200, 'model label must be bounded to <= 200 chars');
        if (option.id === 'gemini-2.5-pro') {
          foundTrimmedGemini = true;
        }
      }
      assert.equal(
        foundTrimmedGemini,
        true,
        'models/  gemini-2.5-pro   must normalize cleanly to gemini-2.5-pro',
      );
    });

    it('BUG probe: upstream error redaction scrubs lowercase URL-encoded and HTML-entity-escaped API keys across /models and /ai', async () => {
      const trickyKey = 'sk-live/sec&ret"key9999';
      const lowerUrlEncoded = 'sk-live%2fsec%26ret%22key9999';
      const htmlEscaped = 'sk-live/sec&amp;ret&quot;key9999';

      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw((endpoint) => {
          if (endpoint.endsWith('/models')) {
            return jsonResponse(401, {
              error: { message: `Gateway rejected bearer=${lowerUrlEncoded}` },
            });
          }
          return new Response(`<html><body>Forbidden token: ${htmlEscaped}</body></html>`, {
            status: 403,
            headers: { 'Content-Type': 'text/html' },
          });
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, trickyKey);

      const modelsRes = await alice.get('/api/settings/ai/models');
      assertErrorJson(modelsRes, 502);
      assert.equal(
        (modelsRes.body.error as string).toLowerCase().includes(lowerUrlEncoded),
        false,
        `lowercase URL-encoded API key leaked in /models error: ${modelsRes.body.error as string}`,
      );

      const project = await createProject(alice, 'HTML Escape Redaction');
      const aiRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Build a stand' });
      assertErrorJson(aiRes, 502);
      assert.equal(
        (aiRes.body.error as string).includes(htmlEscaped),
        false,
        `HTML-entity-escaped API key leaked in /ai error: ${aiRes.body.error as string}`,
      );

      const rows = await pool.query<AiRequestRow>(
        'SELECT status, raw_response, error_message, prompt_tokens, completion_tokens FROM ai_requests WHERE project_id = $1',
        [project.projectId],
      );
      assert.equal(rows.rows.length, 1);
      const storedError = rows.rows[0].error_message === null ? '' : rows.rows[0].error_message;
      assert.equal(
        storedError.includes(htmlEscaped),
        false,
        'HTML-entity-escaped API key must not persist in ai_requests.error_message',
      );
    });

    it('BUG probe: POST /api/projects/:id/ai logs billed promptTokens and completionTokens even when LLM reply lacks valid OpenSCAD or references missing assets', async () => {
      let callCount = 0;
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw(() => {
          callCount += 1;
          if (callCount === 1) {
            return jsonResponse(200, {
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: 'I cannot generate OpenSCAD right now.' },
                },
              ],
              usage: { prompt_tokens: 410, completion_tokens: 95 },
            });
          }
          return jsonResponse(200, {
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '```openscad\nimport("cad_99999.stl");\n```',
                },
              },
            ],
            usage: { prompt_tokens: 520, completion_tokens: 180 },
          });
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Failed Generation Token Accounting');

      const noFenceRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'First attempt' });
      assertErrorJson(noFenceRes, 502);

      const hallucinatedRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Second attempt' });
      assertErrorJson(hallucinatedRes, 502);

      const usageRes = await alice.get('/api/settings/ai/usage');
      assert.equal(usageRes.status, 200);
      const usage = usageRes.body.usage as AiUsageSummary;
      assert.equal(usage.totalRequests, 2);
      assert.equal(usage.errorCount, 2);
      assert.equal(
        usage.totalPromptTokens,
        930,
        `expected billed prompt tokens (410 + 520 = 930) to be recorded, got ${usage.totalPromptTokens}`,
      );
      assert.equal(
        usage.totalCompletionTokens,
        275,
        `expected billed completion tokens (95 + 180 = 275) to be recorded, got ${usage.totalCompletionTokens}`,
      );
      assert.equal(usage.recent[0].promptTokens, 520);
      assert.equal(usage.recent[0].completionTokens, 180);
      assert.equal(usage.recent[1].promptTokens, 410);
      assert.equal(usage.recent[1].completionTokens, 95);
    });
  });

  describe('2. Ancestor prompt history, viewportSnapshot & laserHighlights validation', () => {
    it('handles multi-restore branching chains, DB parent_version_id cycles, and strict viewportSnapshot/laserHighlights type & header checks', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw(() => {
          return jsonResponse(200, {
            choices: [
              { message: { role: 'assistant', content: '```openscad\ncube([15, 15, 15]);\n```' } },
            ],
          });
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Deep Ancestor & Snapshot');
      const v1 = project.latestVersion;

      // v2 (ai: P1) -> v3 (ai: P2) -> v4 (restore v2) -> v5 (manual: M1) -> v6 (ai: P3)
      const v2 = versionOf(
        await alice.post(`/api/projects/${project.projectId}/ai`).send({ prompt: 'P1 base tray' }),
      );
      await alice.post(`/api/projects/${project.projectId}/ai`).send({ prompt: 'P2 abandoned lid' });
      await alice
        .post(`/api/projects/${project.projectId}/versions/${v2.versionId}/restore`)
        .send({});
      await alice.post(`/api/projects/${project.projectId}/versions`).send({
        scadCode: 'cube([20, 20, 5]);',
        source: 'manual',
        prompt: 'M1 manual chamfer',
      });
      await alice.post(`/api/projects/${project.projectId}/ai`).send({ prompt: 'P3 add dividers' });

      const p3Payload = recorded[recorded.length - 1].payload as ChatPayload;
      const p3Text = p3Payload.messages[1].content as string;
      assert.ok(p3Text.includes('1. P1 base tray'));
      assert.ok(p3Text.includes('2. M1 manual chamfer'));
      assert.equal(p3Text.includes('P2 abandoned lid'), false);

      // Restore back to v1 (blank) -> v8 (ai: P4) must have NO history from v2..v6
      await alice
        .post(`/api/projects/${project.projectId}/versions/${v1.versionId}/restore`)
        .send({});
      const v8 = versionOf(
        await alice.post(`/api/projects/${project.projectId}/ai`).send({ prompt: 'P4 fresh start' }),
      );
      const p4Payload = recorded[recorded.length - 1].payload as ChatPayload;
      const p4Text = p4Payload.messages[1].content as string;
      assert.equal(p4Text.includes('Recent edit history'), false);
      assert.equal(p4Text.includes('P1 base tray'), false);
      assert.equal(p4Text.includes('P3 add dividers'), false);

      // Cycle resilience: create v2 <-> v8 cycle in DB and confirm getAncestorPrompts terminates
      await pool.query('UPDATE versions SET parent_version_id = $1 WHERE version_id = $2', [
        v8.versionId,
        v2.versionId,
      ]);
      await pool.query('UPDATE versions SET parent_version_id = $1 WHERE version_id = $2', [
        v2.versionId,
        v8.versionId,
      ]);
      const cycleRes = await alice
        .post(`/api/projects/${project.projectId}/ai`)
        .send({ prompt: 'Survive parent cycle' });
      assert.equal(cycleRes.status, 201);

      // Adversarial viewportSnapshot & laserHighlights inputs rejected before reaching LLM
      const preInvalidCalls = recorded.length;
      const webpAsPng = `data:image/png;base64,${buildMinimalWebp().toString('base64')}`;
      const svgAsPng = `data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`;
      const gifAsJpeg = `data:image/jpeg;base64,${Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;').toString('base64')}`;
      const zeroWidthPng = `data:image/png;base64,${buildHeaderPng(0, 16).toString('base64')}`;
      const hugeDimPng = `data:image/png;base64,${buildHeaderPng(16385, 16).toString('base64')}`;
      const whitespaceBase64 = `data:image/png;base64, ${buildHeaderPng(8, 8).toString('base64')}`;

      const invalidPayloads: object[] = [
        { prompt: 'Bad snap', viewportSnapshot: 12345 },
        { prompt: 'Bad snap', viewportSnapshot: 'data:image/png;base64,====' },
        { prompt: 'Bad snap', viewportSnapshot: 'data:image/png;base64,bad!chars' },
        { prompt: 'Bad snap', viewportSnapshot: whitespaceBase64 },
        { prompt: 'Bad snap', viewportSnapshot: webpAsPng },
        { prompt: 'Bad snap', viewportSnapshot: svgAsPng },
        { prompt: 'Bad snap', viewportSnapshot: gifAsJpeg },
        { prompt: 'Bad snap', viewportSnapshot: zeroWidthPng },
        { prompt: 'Bad snap', viewportSnapshot: hugeDimPng },
        { prompt: 'Bad laser', laserHighlights: 'not-array' },
        { prompt: 'Bad laser', laserHighlights: [null] },
        { prompt: 'Bad laser', laserHighlights: [['array-not-obj']] },
        {
          prompt: 'Float pointCount',
          laserHighlights: [
            {
              color: 'red',
              minX: 0,
              minY: 0,
              minZ: 0,
              maxX: 5,
              maxY: 5,
              maxZ: 5,
              centerX: 2,
              centerY: 2,
              centerZ: 2,
              pointCount: 1.5,
            },
          ],
        },
        {
          prompt: 'Over max pointCount',
          laserHighlights: [
            {
              color: 'blue',
              minX: 0,
              minY: 0,
              minZ: 0,
              maxX: 5,
              maxY: 5,
              maxZ: 5,
              centerX: 2,
              centerY: 2,
              centerZ: 2,
              pointCount: 100001,
            },
          ],
        },
      ];

      for (const payload of invalidPayloads) {
        const badRes = await alice.post(`/api/projects/${project.projectId}/ai`).send(payload);
        assertErrorJson(badRes, 400);
      }
      assert.equal(recorded.length, preInvalidCalls);
    });

    it('BUG probe: POST /api/projects/:id/ai rejects laserHighlights with center outside [min, max], astronomical >1e6 mm coordinates, or duplicate colors', async () => {
      const recorded: RecordedHttpCall[] = [];
      const stubbedApp = createTestAppWithAi(
        pool,
        stubHttpRaw(() => {
          return jsonResponse(200, {
            choices: [{ message: { role: 'assistant', content: '```openscad\ncube(8);\n```' } }],
          });
        }, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(stubbedApp, 'alice');
      await configureAi(alice, BASE_URL, MODEL, API_KEY);
      const project = await createProject(alice, 'Laser Geometric Bounds');
      const aiUrl = `/api/projects/${project.projectId}/ai`;

      const centerOutsideX = {
        color: 'red',
        minX: 0,
        minY: 0,
        minZ: 0,
        maxX: 10,
        maxY: 10,
        maxZ: 10,
        centerX: 500,
        centerY: 5,
        centerZ: 5,
        pointCount: 10,
      };
      const centerOutsideZ = {
        color: 'green',
        minX: 0,
        minY: 0,
        minZ: 2,
        maxX: 10,
        maxY: 10,
        maxZ: 12,
        centerX: 5,
        centerY: 5,
        centerZ: -50,
        pointCount: 10,
      };
      const astronomicalCoords = {
        color: 'blue',
        minX: -1e308,
        minY: 0,
        minZ: 0,
        maxX: 1e308,
        maxY: 0,
        maxZ: 0,
        centerX: 0,
        centerY: 0,
        centerZ: 0,
        pointCount: 1,
      };
      const duplicateRedA = {
        color: 'red',
        minX: 0,
        minY: 0,
        minZ: 0,
        maxX: 4,
        maxY: 4,
        maxZ: 4,
        centerX: 2,
        centerY: 2,
        centerZ: 2,
        pointCount: 8,
      };
      const duplicateRedB = {
        color: 'red',
        minX: 10,
        minY: 0,
        minZ: 0,
        maxX: 14,
        maxY: 4,
        maxZ: 4,
        centerX: 12,
        centerY: 2,
        centerZ: 2,
        pointCount: 6,
      };

      assertErrorJson(
        await alice.post(aiUrl).send({ prompt: 'Center outside X', laserHighlights: [centerOutsideX] }),
        400,
      );
      assertErrorJson(
        await alice.post(aiUrl).send({ prompt: 'Center outside Z', laserHighlights: [centerOutsideZ] }),
        400,
      );
      assertErrorJson(
        await alice.post(aiUrl).send({ prompt: 'Astronomical coords', laserHighlights: [astronomicalCoords] }),
        400,
      );
      assertErrorJson(
        await alice
          .post(aiUrl)
          .send({ prompt: 'Duplicate color regions', laserHighlights: [duplicateRedA, duplicateRedB] }),
        400,
      );

      assert.equal(recorded.length, 0);
      assert.equal(await countAiRequests(pool, project.projectId), 0);
    });
  });

  describe('3. 3D/2D pure libraries & OpenSCAD WASM adversarial edge cases', () => {
    it('handles inverted winding & far-from-origin meshes in computeStlPrintStats, -0/+0 seams & highlight bounds in meshIslands, CRLF/inverted ranges in scadParams, and mixed undo/export in ImageCanvasSession', async () => {
      // Inverted winding (scale -1 on X flips all triangle orientations) still yields +1 cm³
      const flippedBox = new THREE.BoxGeometry(10, 10, 10);
      flippedBox.scale(-1, 1, 1);
      const flippedStats = computeStlPrintStats(flippedBox);
      assert.equal(flippedStats.volumeCm3, 1);
      assert.equal(flippedStats.triangleCount, 12);
      flippedBox.dispose();

      // Far-from-origin Float64 box preserves volume without catastrophic cancellation
      const farBox = new THREE.BoxGeometry(10, 10, 10);
      farBox.translate(500000, -500000, 500000);
      const farStats = computeStlPrintStats(farBox);
      assertNear(farStats.volumeCm3, 1, 1e-2);
      farBox.dispose();

      // -0 vs +0 seam vertices join into 1 connected island
      const seamTris = new Float32Array([
        0, 0, 0, 1, 0, 0, 0, 1, 0,
        -0, -0, -0, 0, 1, 0, -1, 0, 0,
      ]);
      const seamGeom = new THREE.BufferGeometry();
      seamGeom.setAttribute('position', new THREE.BufferAttribute(seamTris, 3));
      const seamAnalysis = analyzeMeshIslands(seamGeom);
      assert.equal(seamAnalysis.islandCount, 1);
      const invalidHighlight = buildIslandHighlightGeometry(seamGeom, 99, seamAnalysis);
      assert.equal(invalidHighlight.getAttribute('position'), undefined);
      invalidHighlight.dispose();
      seamGeom.dispose();

      // CRLF preservation, $-special var exclusion, inverted [100:10] fallback, non-finite rejection
      const crlfScad = '$fn = 48;\r\nwidth = 30; // [100:10] inverted hint\r\ncube(width);\r\n';
      const crlfParams = extractScadParameters(crlfScad);
      assert.equal(crlfParams.length, 1);
      assert.equal(crlfParams[0].name, 'width');
      assert.ok(crlfParams[0].min < crlfParams[0].max);
      const crlfUpdated = updateScadParameter(crlfScad, 'width', 45);
      assert.equal(crlfUpdated.includes('\r\n'), true);
      assert.throws(() => updateScadParameter(crlfScad, 'width', Number.NaN));
      assert.throws(() => updateScadParameter(crlfScad, 'width', Number.POSITIVE_INFINITY));

      // ScadParser image/CAD derivation and OpenSCAD $fn dynamic scoping survive scadTransforms wrapping
      const parser = new ScadParser();
      const wrappedAssetScad = applyScadRotate(
        'surface(file = "img_7.png", invert = true);\nimport("cad_9.stl");',
        'z',
        90,
      );
      assert.deepEqual(parser.extractGeometryImageIds(wrappedAssetScad), [7]);
      assert.deepEqual(parser.extractGeometryCadAssets(wrappedAssetScad), [
        { cadAssetId: 9, extension: 'stl' },
      ]);

      const lowFnRotated = await compileScadToGeometry(applyScadRotate('$fn = 8;\ncylinder(h = 10, r = 5);', 'x', 90));
      const highFnRotated = await compileScadToGeometry(applyScadRotate('$fn = 48;\ncylinder(h = 10, r = 5);', 'x', 90));
      assert.ok(
        computeStlPrintStats(highFnRotated).triangleCount > computeStlPrintStats(lowFnRotated).triangleCount,
        '$fn inside wrapped scadTransforms module must still control tessellation',
      );
      lowFnRotated.dispose();
      highFnRotated.dispose();

      // ImageCanvasSession mixed erase + wand (integer coords) + draw + crop + 10-step undo cap
      await withFakeCanvasDom(async () => {
        const pixels = new Uint8ClampedArray(8 * 8 * 4);
        pixels.fill(200);
        let p = 0;
        while (p < 64) {
          pixels[p * 4 + 3] = 255;
          p += 1;
        }
        const session = new ImageCanvasSession({ width: 8, height: 8, pixels } as unknown as ImageBitmap);
        assert.equal(session.magicWandErase(2, 2, 5), true);
        assert.equal(session.magicWandErase(2, 2, 5), false);
        session.beginDrawStroke(4, 4, 1, '#000000');
        session.endDrawStroke();
        session.beginEraseStroke(1, 1, 1);
        session.endEraseStroke();
        let extra = 0;
        while (extra < 9) {
          session.beginDrawStroke(3, 3, 1, '#ffffff');
          session.endDrawStroke();
          extra += 1;
        }
        session.applyCrop({ x: 1, y: 1, width: 5, height: 5 });
        assert.deepEqual(session.getDimensions(), { width: 5, height: 5 });
        let undos = 0;
        while (session.undo()) {
          undos += 1;
        }
        assert.equal(undos, 10);
        assert.deepEqual(session.getDimensions(), { width: 8, height: 8 });
        const blob = await session.exportPngBlob();
        assert.equal(blob.type, 'image/png');
      });
    });

    it('BUG probe: scadTransforms preserves parametric sliders & top-level use<> directives and blocks sub-0.0001 rounding to zero-scale or empty plane cuts', async () => {
      // 1) Parametric model must retain its tunable parameters after 3D transforms
      const parametricScad = [
        'width = 40; // [10:100] width in mm',
        'height = 20; // [5:60] height in mm',
        'cube([width, 15, height]);',
      ].join('\n');

      const rotatedScad = applyScadRotate(parametricScad, 'z', 90);
      const paramsAfterRotate = extractScadParameters(rotatedScad);
      assert.equal(
        paramsAfterRotate.length,
        2,
        `expected 2 tunable parameters to survive applyScadRotate, got ${paramsAfterRotate.length}`,
      );
      const resizedAfterRotate = updateScadParameter(rotatedScad, 'width', 65);
      const resizedGeom = await compileScadToGeometry(resizedAfterRotate);
      const resizedBounds = measureGeometryBounds(resizedGeom);
      assertNear(resizedBounds.sizeX, 15, 1e-4);
      assertNear(resizedBounds.sizeY, 65, 1e-4);
      assertNear(resizedBounds.sizeZ, 20, 1e-4);
      resizedGeom.dispose();

      // 2) Imported .scad files with top-level `use <...>` must not break OpenSCAD grammar when transformed
      const withUseScad = applyScadRotate('use <helper_lib.scad>\nhelper_peg();', 'x', 90);
      const withUseGeom = await compileScadWithFiles(withUseScad, {
        '/helper_lib.scad': 'module helper_peg() { cube([8, 8, 20]); }\n',
      });
      const withUseBounds = measureGeometryBounds(withUseGeom);
      assertNear(withUseBounds.sizeY, 20, 1e-4);
      withUseGeom.dispose();

      // 3) Sub-0.00005 scale factor must NOT pass > 0 check and then emit degenerate `scale([0, ...])`
      let tinyScaleThrew = false;
      let tinyScaleCode = '';
      try {
        tinyScaleCode = applyScadScale('cube(10);', 0.00004, 1, 1);
      } catch {
        tinyScaleThrew = true;
      }
      if (!tinyScaleThrew) {
        assert.equal(
          tinyScaleCode.includes('scale([0,'),
          false,
          `applyScadScale must never emit degenerate scale([0, ...]): ${tinyScaleCode}`,
        );
        const tinyGeom = await compileScadToGeometry(tinyScaleCode);
        assert.ok(measureGeometryBounds(tinyGeom).sizeX > 0);
        tinyGeom.dispose();
      }

      // 3) Near-top / near-bottom plane cuts must NOT round to an empty zero-overlap OpenSCAD intersection
      let nearTopThrew = false;
      let nearTopCode = '';
      try {
        nearTopCode = applyScadPlaneCut('cube(10);', 'above', 9.99996, {
          minZ: 0,
          maxZ: 10,
          maxExtent: 10,
        });
      } catch {
        nearTopThrew = true;
      }
      if (!nearTopThrew) {
        const nearTopGeom = await compileScadToGeometry(nearTopCode);
        assert.ok(measureGeometryBounds(nearTopGeom).sizeZ > 0);
        nearTopGeom.dispose();
      }
    });

    it('BUG probe: scadParams tracks multi-line string literals, preserves round-trip parseability in updateScadParameter, and never returns step = 0', () => {
      const multiLineStringScad = [
        'label = "header line',
        'fake_in_string = 42;',
        '"; module inner() {',
        '  leaked_module_local = 77;',
        '  cube(leaked_module_local);',
        '}',
        'real_size = 25;',
        'inner();',
      ].join('\n');

      const extracted = extractScadParameters(multiLineStringScad);
      assert.deepEqual(
        extracted.map((p) => p.name),
        ['real_size'],
        `expected only ['real_size'], got ${JSON.stringify(extracted.map((p) => p.name))}`,
      );

      // Sub-0.00005 explicit step hint must never produce invalid HTML step=0
      const tinyStepParams = extractScadParameters('gap = 0.01; // [0:0.00004:1]\ncube(10);');
      assert.equal(tinyStepParams.length, 1);
      assert.ok(tinyStepParams[0].step > 0, `slider step must be > 0, got ${tinyStepParams[0].step}`);

      // Sub-0.00005 positive update must not silently collapse to 0
      let subMilliThrew = false;
      let subMilliUpdated = '';
      try {
        subMilliUpdated = updateScadParameter('tol = 0.5;\ncube(10);', 'tol', 0.00002);
      } catch {
        subMilliThrew = true;
      }
      if (!subMilliThrew) {
        const reparsed = extractScadParameters(subMilliUpdated);
        assert.equal(reparsed.length, 1);
        assert.ok(reparsed[0].value > 0, `expected positive value, got ${reparsed[0].value}`);
      }

      // Extreme scientific value must either be rejected or remain parseable on the next pass
      let hugeThrew = false;
      let hugeUpdated = '';
      try {
        hugeUpdated = updateScadParameter('width = 10;\ncube(width);', 'width', 1e21);
      } catch {
        hugeThrew = true;
      }
      if (!hugeThrew) {
        const reparsedHuge = extractScadParameters(hugeUpdated);
        assert.equal(
          reparsedHuge.length,
          1,
          `updateScadParameter emitted unparseable literal: ${hugeUpdated}`,
        );
      }
    });

    it('BUG probe: computeStlPrintStats ignores NaN at vertex 0 and meshIslands rejects NaN or zero-extent degenerate STL exports', () => {
      // Triangle 0 has NaN, followed by 12 valid triangles of a 10x10x10 cube
      const cleanBox = new THREE.BoxGeometry(10, 10, 10).toNonIndexed();
      const boxPos = cleanBox.getAttribute('position');
      const withLeadingNan = new Float32Array(9 + boxPos.count * 3);
      withLeadingNan[0] = Number.NaN;
      let idx = 0;
      while (idx < boxPos.count) {
        withLeadingNan[9 + idx * 3] = boxPos.getX(idx);
        withLeadingNan[9 + idx * 3 + 1] = boxPos.getY(idx);
        withLeadingNan[9 + idx * 3 + 2] = boxPos.getZ(idx);
        idx += 1;
      }
      cleanBox.dispose();

      const nanFirstGeom = new THREE.BufferGeometry();
      nanFirstGeom.setAttribute('position', new THREE.BufferAttribute(withLeadingNan, 3));
      const nanFirstStats = computeStlPrintStats(nanFirstGeom);
      assert.equal(
        nanFirstStats.volumeCm3,
        1,
        `NaN at vertex 0 must not poison valid triangles to 0 cm³, got ${nanFirstStats.volumeCm3}`,
      );

      // Exporting STL with NaN triangle or leaving only a 0-size point sliver must be rejected
      const cubePlusPointSliver = new Float32Array(withLeadingNan.length);
      cubePlusPointSliver.set(withLeadingNan);
      cubePlusPointSliver[0] = 50;
      cubePlusPointSliver[1] = 50;
      cubePlusPointSliver[2] = 50;
      cubePlusPointSliver[3] = 50;
      cubePlusPointSliver[4] = 50;
      cubePlusPointSliver[5] = 50;
      cubePlusPointSliver[6] = 50;
      cubePlusPointSliver[7] = 50;
      cubePlusPointSliver[8] = 50;

      const sliverGeom = new THREE.BufferGeometry();
      sliverGeom.setAttribute('position', new THREE.BufferAttribute(cubePlusPointSliver, 3));
      const sliverAnalysis = analyzeMeshIslands(sliverGeom);
      if (sliverAnalysis.islandCount > 1) {
        // Island 0 is the 0x0x0 degenerate point; Island 1 is the real cube.
        // Deleting Island 1 leaves a zero-size mesh that server cadValidation rejects with 400.
        assert.throws(
          () => exportGeometryWithoutIsland(sliverGeom, 1),
          'deleting the only non-degenerate solid must be rejected',
        );
      }

      // Deleting the valid cube from nanFirstGeom must never write NaN floats into a binary STL
      const nanAnalysis = analyzeMeshIslands(nanFirstGeom);
      if (nanAnalysis.islandCount > 1) {
        assert.throws(
          () => exportGeometryWithoutIsland(nanFirstGeom, 1),
          'exportGeometryWithoutIsland must never emit NaN vertices into binary STL',
        );
      }

      nanFirstGeom.dispose();
      sliverGeom.dispose();
    });

    it('BUG probe: ImageCanvasSession magicWandErase maps fractional pixel coords via floor (including right/bottom border pixels) and preserves mixed-tool undo cap', async () => {
      await withFakeCanvasDom(async () => {
        // 10x10 image: x=0 is red, x=1..8 is green, x=9 is blue
        const width = 10;
        const height = 10;
        const sourcePixels = new Uint8ClampedArray(width * height * 4);
        let py = 0;
        while (py < height) {
          let px = 0;
          while (px < width) {
            const off = (py * width + px) * 4;
            if (px === 0) {
              sourcePixels[off] = 255;
            } else if (px === 9) {
              sourcePixels[off + 2] = 255;
            } else {
              sourcePixels[off + 1] = 255;
            }
            sourcePixels[off + 3] = 255;
            px += 1;
          }
          py += 1;
        }
        const bitmapStub = { width, height, pixels: sourcePixels } as unknown as ImageBitmap;
        const session = new ImageCanvasSession(bitmapStub);

        assert.throws(() => session.magicWandErase(2, 2, -1));
        assert.throws(() => session.magicWandErase(2, 2, Number.NaN));
        assert.equal(
          session.magicWandErase(-0.2, 5, 10),
          false,
          'negative coordinate x=-0.2 is outside [0, width) and must return false instead of rounding to 0',
        );
        assert.equal(session.magicWandErase(10.2, 5, 10), false);
        assert.equal(session.canUndo(), false);

        // Clicking inside rightmost pixel column x=9 at fractional x=9.7 must erase blue column 9
        const erasedRightBorder = session.magicWandErase(9.7, 5.2, 10);
        assert.equal(
          erasedRightBorder,
          true,
          'clicking fractional x=9.7 inside pixel 9 of a 10px-wide image must erase column 9',
        );
        assert.equal(session.canUndo(), true);

        // Clicking already-transparent pixel at (9.2, 5.2) must be a no-op
        assert.equal(session.magicWandErase(9.2, 5.2, 10), false);

        // Clicking inside leftmost 1px border x=0 at fractional x=0.7 must erase red column 0 (NOT green column 1)
        assert.equal(session.magicWandErase(0.7, 5.2, 10), true);
        const probeCanvas = new FakeRasterCanvas();
        probeCanvas.width = width;
        probeCanvas.height = height;
        session.renderToCanvas(probeCanvas as unknown as HTMLCanvasElement);
        const col0Alpha = probeCanvas.pixels[(5 * width + 0) * 4 + 3];
        const col1Alpha = probeCanvas.pixels[(5 * width + 1) * 4 + 3];
        assert.equal(col0Alpha, 0, 'column 0 (red) must be erased when clicking x=0.7');
        assert.equal(col1Alpha, 255, 'column 1 (green) must remain intact when clicking x=0.7');

        // Mixed draw + erase + crop + 12 actions caps undo history cleanly at 10 snapshots
        let strokeIdx = 0;
        while (strokeIdx < 11) {
          session.beginDrawStroke(3, 3, 1, '#000000');
          session.continueDrawStroke(4, 4, 1, '#000000');
          session.endDrawStroke();
          strokeIdx += 1;
        }
        session.applyCrop({ x: 1, y: 1, width: 6, height: 6 });
        assert.deepEqual(session.getDimensions(), { width: 6, height: 6 });

        let undoCount = 0;
        while (session.undo()) {
          undoCount += 1;
        }
        assert.equal(undoCount, 10, 'undo stack must cap at MAX_UNDO_SNAPSHOTS = 10');
        assert.deepEqual(session.getDimensions(), { width: 10, height: 10 });

        const exported = await session.exportPngBlob();
        assert.equal(exported.type, 'image/png');
        assert.ok(exported.size > 0);
      });
    });
  });
});
