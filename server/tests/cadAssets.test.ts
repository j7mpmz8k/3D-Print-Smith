import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, createTestAppWithAi, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'cad-assets-1';
const MAX_CAD_UPLOAD_BYTES = 25 * 1024 * 1024;
const TEST_AI_TIMEOUT_MS = 180000;
const BASE_URL = 'https://llm.example.com/v1';
const MODEL = 'printsmith-cad-model';
const API_KEY = 'sk-cad-secret-key';

const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

interface CadAssetMeta {
  cadAssetId: number;
  projectId: number;
  filename: string;
  originalFilename: string;
  sourceFormat: string;
  storedFormat: 'stl' | 'svg' | 'dxf' | 'off';
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  byteLength: number;
  hasThumbnail: boolean;
  createdAt: string;
}

interface VersionCadAssetLink {
  cadAssetId: number;
  filename: string;
  storedFormat: 'stl' | 'svg' | 'dxf' | 'off';
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  hasThumbnail: boolean;
  scadCode: string;
  images: { imageId: number; role: string }[];
  cadAssets: VersionCadAssetLink[];
}

interface ProjectDetail {
  projectId: number;
  title: string;
  visibility: string;
  remixedFromVersionId: number | null;
  latestVersion: VersionDetail;
}

interface RecordedAiRequest {
  endpoint: string;
  payload: {
    model: string;
    messages: { role: string; content: unknown }[];
  };
}

interface AiRequestRow {
  status: string;
  version_id: number | null;
  error_message: string | null;
}

interface UploadCadFile {
  data: Buffer;
  filename: string;
  contentType: string;
}

function cadAssetOf(response: request.Response): CadAssetMeta {
  return response.body.cadAsset as CadAssetMeta;
}

function cadAssetsOf(response: request.Response): CadAssetMeta[] {
  return response.body.cadAssets as CadAssetMeta[];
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
  assert.ok((response.body.error as string).length > 0);
}

function assertNear(actual: number, expected: number, tolerance: number): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`,
  );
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

async function uploadCadAsset(
  caller: request.Agent,
  projectId: number,
  file: UploadCadFile,
  storedFormat: string,
  sourceFormat: string,
): Promise<request.Response> {
  return await caller
    .post(`/api/projects/${projectId}/cad-assets`)
    .field('storedFormat', storedFormat)
    .field('sourceFormat', sourceFormat)
    .attach('file', file.data, {
      filename: file.filename,
      contentType: file.contentType,
    });
}

async function configureAi(agent: request.Agent): Promise<void> {
  const response = await agent
    .put('/api/settings/ai')
    .send({ baseUrl: BASE_URL, model: MODEL, apiKey: API_KEY });
  assert.equal(response.status, 200);
}

async function countRowsWhere(
  pool: Pool,
  table: string,
  column: string,
  value: number,
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = $1`,
    [value],
  );
  return Number(result.rows[0].count);
}

// ---------------------------------------------------------------------------
// Synthesized CAD test payloads (watertight box STL, SVG, DXF, OFF).

function buildBoxStl(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Buffer {
  const c000: [number, number, number] = [minX, minY, minZ];
  const c100: [number, number, number] = [maxX, minY, minZ];
  const c110: [number, number, number] = [maxX, maxY, minZ];
  const c010: [number, number, number] = [minX, maxY, minZ];
  const c001: [number, number, number] = [minX, minY, maxZ];
  const c101: [number, number, number] = [maxX, minY, maxZ];
  const c111: [number, number, number] = [maxX, maxY, maxZ];
  const c011: [number, number, number] = [minX, maxY, maxZ];

  const triangles: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ][] = [
    [[0, 0, -1], c000, c010, c110],
    [[0, 0, -1], c000, c110, c100],
    [[0, 0, 1], c001, c101, c111],
    [[0, 0, 1], c001, c111, c011],
    [[0, -1, 0], c000, c100, c101],
    [[0, -1, 0], c000, c101, c001],
    [[0, 1, 0], c010, c011, c111],
    [[0, 1, 0], c010, c111, c110],
    [[-1, 0, 0], c000, c001, c011],
    [[-1, 0, 0], c000, c011, c010],
    [[1, 0, 0], c100, c110, c111],
    [[1, 0, 0], c100, c111, c101],
  ];

  const buffer = Buffer.alloc(84 + triangles.length * 50);
  buffer.write('PrintSmith test binary STL', 0, 'ascii');
  buffer.writeUInt32LE(triangles.length, 80);

  for (const [index, tri] of triangles.entries()) {
    const base = 84 + index * 50;
    const normal = tri[0];
    const v0 = tri[1];
    const v1 = tri[2];
    const v2 = tri[3];
    buffer.writeFloatLE(normal[0], base);
    buffer.writeFloatLE(normal[1], base + 4);
    buffer.writeFloatLE(normal[2], base + 8);
    buffer.writeFloatLE(v0[0], base + 12);
    buffer.writeFloatLE(v0[1], base + 16);
    buffer.writeFloatLE(v0[2], base + 20);
    buffer.writeFloatLE(v1[0], base + 24);
    buffer.writeFloatLE(v1[1], base + 28);
    buffer.writeFloatLE(v1[2], base + 32);
    buffer.writeFloatLE(v2[0], base + 36);
    buffer.writeFloatLE(v2[1], base + 40);
    buffer.writeFloatLE(v2[2], base + 44);
  }
  return buffer;
}

function buildZeroTriangleStl(): Buffer {
  const buffer = Buffer.alloc(84);
  buffer.write('empty', 0, 'ascii');
  buffer.writeUInt32LE(0, 80);
  return buffer;
}

function buildNaNStl(): Buffer {
  const buffer = buildBoxStl(0, 0, 0, 1, 1, 1).subarray(0, 84 + 50);
  buffer.writeUInt32LE(1, 80);
  buffer.writeFloatLE(Number.NaN, 84 + 12);
  return Buffer.from(buffer);
}

function buildValidSvg(): Buffer {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect x="5" y="5" width="30" height="30" fill="black"/></svg>',
    'utf8',
  );
}

function buildValidDxf(): Buffer {
  return Buffer.from(
    [
      '0',
      'SECTION',
      '2',
      'ENTITIES',
      '0',
      'LWPOLYLINE',
      '8',
      '0',
      '90',
      '4',
      '70',
      '1',
      '10',
      '0',
      '20',
      '0',
      '10',
      '20',
      '20',
      '0',
      '10',
      '20',
      '20',
      '20',
      '10',
      '0',
      '20',
      '20',
      '0',
      'ENDSEC',
      '0',
      'EOF',
      '',
    ].join('\n'),
    'utf8',
  );
}

function buildValidOff(): Buffer {
  return Buffer.from(
    [
      'OFF',
      '8 6 0',
      '-5 0 1',
      '5 0 1',
      '5 10 1',
      '-5 10 1',
      '-5 0 11',
      '5 0 11',
      '5 10 11',
      '-5 10 11',
      '4 0 3 2 1',
      '4 4 5 6 7',
      '4 0 1 5 4',
      '4 2 3 7 6',
      '4 0 4 7 3',
      '4 1 2 6 5',
    ].join('\n'),
    'utf8',
  );
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildMinimalPng(width: number, height: number, tagText: string): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from(tagText, 'ascii')),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function readStlTriangleCount(bytes: Uint8Array): number {
  assert.ok(bytes.byteLength >= 84, 'compiled STL must include 84-byte header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  assert.equal(bytes.byteLength, 84 + count * 50, 'compiled STL byte length must match triangle count');
  return count;
}

async function compileWithOpenScad(
  scadCode: string,
  assets: { filename: string; data: Uint8Array }[],
): Promise<Uint8Array> {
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
    instantiateWasm: (imports: unknown, receiveInstance: (instance: unknown) => void) => {
      return WebAssembly.instantiate(readFileSync(OPENSCAD_WASM_PATH), imports as WebAssembly.Imports).then(
        (result) => {
          receiveInstance(result.instance);
          return result.instance.exports;
        },
      );
    },
  });

  for (const asset of assets) {
    instance.FS.writeFile(`/${asset.filename}`, asset.data);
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
  return instance.FS.readFile('/output.stl', { encoding: 'binary' }).slice();
}

function stubChatReply(replyProvider: () => string, recorded: RecordedAiRequest[]): typeof fetch {
  const fetchFn: typeof fetch = (input, init) => {
    let rawBody = '';
    if (init !== undefined && typeof init.body === 'string') {
      rawBody = init.body;
    }
    recorded.push({
      endpoint: String(input),
      payload: JSON.parse(rawBody) as RecordedAiRequest['payload'],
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

describe('CAD assets API & OpenSCAD WASM integration', () => {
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

  it('enforces auth, ownership, pre-multer 404, and public read rules on project CAD routes', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const project = await createProject(alice, 'Private CAD');
    const stl = buildBoxStl(0, 0, 0, 10, 20, 30);

    // Unauthenticated POST -> 401
    assertErrorJson(
      await uploadCadAsset(
        request(app),
        project.projectId,
        { data: stl, filename: 'box.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
      401,
    );

    // Private project GET and POST by non-owner or anonymous -> 404
    assertErrorJson(await bob.get(`/api/projects/${project.projectId}/cad-assets`), 404);
    assertErrorJson(await request(app).get(`/api/projects/${project.projectId}/cad-assets`), 404);
    assertErrorJson(
      await uploadCadAsset(
        bob,
        project.projectId,
        { data: stl, filename: 'box.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
      404,
    );

    // Pre-multer 404 when non-owner sends an oversized multipart payload (> 25 MB)
    const oversizedPayload = Buffer.alloc(MAX_CAD_UPLOAD_BYTES + 1024, 0x41);
    let preMulterStatus = 0;
    try {
      const response = await uploadCadAsset(
        bob,
        project.projectId,
        { data: oversizedPayload, filename: 'huge.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      );
      preMulterStatus = response.status;
      assertErrorJson(response, 404);
    } catch (err) {
      // If Express closes the socket after sending 404 before draining 25 MB,
      // supertest can observe ECONNRESET/EPIPE; re-verify with a normal upload
      // that verifyCadUploadTarget rejects non-owners before multer.
      assert.ok(err instanceof Error);
      assert.equal(preMulterStatus, 0);
    }

    // Publish project: anonymous and Bob can GET (200), Bob still gets 404 on POST
    const published = await alice
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const anonList = await request(app).get(`/api/projects/${project.projectId}/cad-assets`);
    assert.equal(anonList.status, 200);
    assert.deepEqual(cadAssetsOf(anonList), []);

    const bobList = await bob.get(`/api/projects/${project.projectId}/cad-assets`);
    assert.equal(bobList.status, 200);
    assert.deepEqual(cadAssetsOf(bobList), []);

    assertErrorJson(
      await uploadCadAsset(
        bob,
        project.projectId,
        { data: stl, filename: 'intruder.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
      404,
    );
  });

  it('validates STL, SVG, DXF, and OFF uploads and recomputes exact server-side metrics', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'Multi-Format CAD');

    // STL (from STEP source)
    const stlBytes = buildBoxStl(0, 0, 0, 10, 20, 30);
    const stlResponse = await uploadCadAsset(
      alice,
      project.projectId,
      { data: stlBytes, filename: 'bracket.step', contentType: 'application/octet-stream' },
      'stl',
      'step',
    );
    assert.equal(stlResponse.status, 201);
    assert.deepEqual(Object.keys(stlResponse.body), ['cadAsset']);
    const stlMeta = cadAssetOf(stlResponse);
    assert.ok(stlMeta.cadAssetId > 0);
    assert.equal(stlMeta.projectId, project.projectId);
    assert.equal(stlMeta.filename, `cad_${stlMeta.cadAssetId}.stl`);
    assert.equal(stlMeta.originalFilename, 'bracket.step');
    assert.equal(stlMeta.sourceFormat, 'step');
    assert.equal(stlMeta.storedFormat, 'stl');
    assert.equal(stlMeta.triangleCount, 12);
    assertNear(stlMeta.sizeX, 10, 1e-4);
    assertNear(stlMeta.sizeY, 20, 1e-4);
    assertNear(stlMeta.sizeZ, 30, 1e-4);
    assertNear(stlMeta.bboxMinX, 0, 1e-4);
    assertNear(stlMeta.bboxMinY, 0, 1e-4);
    assertNear(stlMeta.bboxMinZ, 0, 1e-4);
    assertNear(stlMeta.bboxMaxX, 10, 1e-4);
    assertNear(stlMeta.bboxMaxY, 20, 1e-4);
    assertNear(stlMeta.bboxMaxZ, 30, 1e-4);
    assert.equal(stlMeta.byteLength, 684);
    assert.equal(stlMeta.hasThumbnail, false);
    assert.ok(!Number.isNaN(Date.parse(stlMeta.createdAt)));

    // SVG
    const svgBytes = buildValidSvg();
    const svgResponse = await uploadCadAsset(
      alice,
      project.projectId,
      { data: svgBytes, filename: 'logo.svg', contentType: 'image/svg+xml' },
      'svg',
      'svg',
    );
    assert.equal(svgResponse.status, 201);
    const svgMeta = cadAssetOf(svgResponse);
    assert.equal(svgMeta.filename, `cad_${svgMeta.cadAssetId}.svg`);
    assert.equal(svgMeta.storedFormat, 'svg');
    assert.equal(svgMeta.sourceFormat, 'svg');
    assert.equal(svgMeta.triangleCount, 0);
    assert.equal(svgMeta.byteLength, svgBytes.byteLength);

    // DXF
    const dxfBytes = buildValidDxf();
    const dxfResponse = await uploadCadAsset(
      alice,
      project.projectId,
      { data: dxfBytes, filename: 'profile.dxf', contentType: 'application/dxf' },
      'dxf',
      'dxf',
    );
    assert.equal(dxfResponse.status, 201);
    const dxfMeta = cadAssetOf(dxfResponse);
    assert.equal(dxfMeta.filename, `cad_${dxfMeta.cadAssetId}.dxf`);
    assert.equal(dxfMeta.storedFormat, 'dxf');
    assert.equal(dxfMeta.sourceFormat, 'dxf');
    assert.equal(dxfMeta.triangleCount, 0);
    assert.equal(dxfMeta.byteLength, dxfBytes.byteLength);

    // OFF
    const offBytes = buildValidOff();
    const offResponse = await uploadCadAsset(
      alice,
      project.projectId,
      { data: offBytes, filename: 'cube.off', contentType: 'text/plain' },
      'off',
      'off',
    );
    assert.equal(offResponse.status, 201);
    const offMeta = cadAssetOf(offResponse);
    assert.equal(offMeta.filename, `cad_${offMeta.cadAssetId}.off`);
    assert.equal(offMeta.storedFormat, 'off');
    assert.equal(offMeta.sourceFormat, 'off');
    assert.equal(offMeta.triangleCount, 12);
    assertNear(offMeta.bboxMinX, -5, 1e-4);
    assertNear(offMeta.bboxMaxX, 5, 1e-4);
    assertNear(offMeta.bboxMinY, 0, 1e-4);
    assertNear(offMeta.bboxMaxY, 10, 1e-4);
    assertNear(offMeta.bboxMinZ, 1, 1e-4);
    assertNear(offMeta.bboxMaxZ, 11, 1e-4);
    assertNear(offMeta.sizeX, 10, 1e-4);
    assertNear(offMeta.sizeY, 10, 1e-4);
    assertNear(offMeta.sizeZ, 10, 1e-4);

    // List returns newest first without binary data
    const listResponse = await alice.get(`/api/projects/${project.projectId}/cad-assets`);
    assert.equal(listResponse.status, 200);
    const listed = cadAssetsOf(listResponse);
    assert.deepEqual(
      listed.map((item) => item.cadAssetId),
      [offMeta.cadAssetId, dxfMeta.cadAssetId, svgMeta.cadAssetId, stlMeta.cadAssetId],
    );
    for (const item of listed) {
      assert.equal('data' in item, false);
    }
  });

  it('rejects malformed STL/SVG/DXF/OFF, unknown formats, and > 25 MB uploads', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'Invalid CADs');

    const invalidCases: {
      data: Buffer;
      filename: string;
      storedFormat: string;
      sourceFormat: string;
    }[] = [
      { data: Buffer.from('short', 'utf8'), filename: 'trunc.stl', storedFormat: 'stl', sourceFormat: 'stl' },
      { data: buildZeroTriangleStl(), filename: 'empty.stl', storedFormat: 'stl', sourceFormat: 'stl' },
      { data: buildNaNStl(), filename: 'nan.stl', storedFormat: 'stl', sourceFormat: 'stl' },
      {
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8'),
        filename: 'xss1.svg',
        storedFormat: 'svg',
        sourceFormat: 'svg',
      },
      {
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', 'utf8'),
        filename: 'xss2.svg',
        storedFormat: 'svg',
        sourceFormat: 'svg',
      },
      {
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)">x</a></svg>', 'utf8'),
        filename: 'xss3.svg',
        storedFormat: 'svg',
        sourceFormat: 'svg',
      },
      {
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>', 'utf8'),
        filename: 'xss4.svg',
        storedFormat: 'svg',
        sourceFormat: 'svg',
      },
      {
        data: Buffer.from('0\nENTITIES\n0\nENDSEC\n', 'utf8'),
        filename: 'bad.dxf',
        storedFormat: 'dxf',
        sourceFormat: 'dxf',
      },
      {
        data: Buffer.from('OFF\n3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 9\n', 'utf8'),
        filename: 'bad.off',
        storedFormat: 'off',
        sourceFormat: 'off',
      },
      {
        data: buildBoxStl(0, 0, 0, 1, 1, 1),
        filename: 'unknown.xyz',
        storedFormat: 'xyz',
        sourceFormat: 'stl',
      },
      {
        data: buildBoxStl(0, 0, 0, 1, 1, 1),
        filename: 'unknownsrc.stl',
        storedFormat: 'stl',
        sourceFormat: 'xyz',
      },
    ];

    for (const invalidCase of invalidCases) {
      assertErrorJson(
        await uploadCadAsset(
          alice,
          project.projectId,
          {
            data: invalidCase.data,
            filename: invalidCase.filename,
            contentType: 'application/octet-stream',
          },
          invalidCase.storedFormat,
          invalidCase.sourceFormat,
        ),
        400,
      );
    }

    // Oversized > 25 MB -> 413
    const oversizedStl = Buffer.alloc(MAX_CAD_UPLOAD_BYTES + 1024, 0x00);
    assertErrorJson(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: oversizedStl, filename: 'oversized.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
      413,
    );

    const listed = cadAssetsOf(await alice.get(`/api/projects/${project.projectId}/cad-assets`));
    assert.deepEqual(listed, [], 'rejected uploads must not persist CAD assets');
  });

  it('serves binary CAD downloads with attachment headers and anti-oracle 404 privacy', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const project = await createProject(alice, 'Download Privacy');

    const svgBytes = buildValidSvg();
    const uploaded = await uploadCadAsset(
      alice,
      project.projectId,
      { data: svgBytes, filename: 'shape.svg', contentType: 'image/svg+xml' },
      'svg',
      'svg',
    );
    assert.equal(uploaded.status, 201);
    const asset = cadAssetOf(uploaded);
    const downloadPath = `/api/cad-assets/${asset.cadAssetId}`;

    // Private project: non-owner and anonymous receive exact same 404 body as missing ID
    const bobPrivate = await bob.get(downloadPath);
    const anonPrivate = await request(app).get(downloadPath);
    const missingAsset = await request(app).get('/api/cad-assets/999999');
    assertErrorJson(bobPrivate, 404);
    assertErrorJson(anonPrivate, 404);
    assertErrorJson(missingAsset, 404);
    assert.deepEqual(bobPrivate.body, { error: 'CAD asset not found' });
    assert.deepEqual(anonPrivate.body, { error: 'CAD asset not found' });
    assert.deepEqual(missingAsset.body, { error: 'CAD asset not found' });

    // Owner download checks headers and exact bytes
    const ownerDownload = await alice.get(downloadPath);
    assert.equal(ownerDownload.status, 200);
    assert.equal(ownerDownload.headers['content-type'], 'application/octet-stream');
    assert.equal(
      ownerDownload.headers['content-disposition'],
      `attachment; filename="cad_${asset.cadAssetId}.svg"`,
    );
    assert.equal(ownerDownload.headers['x-content-type-options'], 'nosniff');
    assert.equal(ownerDownload.headers['cache-control'], 'private, max-age=60');
    assert.ok(Buffer.isBuffer(ownerDownload.body));
    assert.ok((ownerDownload.body as Buffer).equals(svgBytes));

    // Public project readable anonymously
    await alice.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });
    const anonPublic = await request(app).get(downloadPath);
    assert.equal(anonPublic.status, 200);
    assert.equal(anonPublic.headers['content-type'], 'application/octet-stream');
    assert.ok((anonPublic.body as Buffer).equals(svgBytes));
  });

  it('derives version_cad_assets links, rejects foreign/mismatched/missing refs, and cascades project delete', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const aliceProject = await createProject(alice, 'Alice CAD');
    const bobProject = await createProject(bob, 'Bob CAD');

    const stlBytes = buildBoxStl(0, 0, 0, 10, 20, 30);
    const stlUpload = await uploadCadAsset(
      alice,
      aliceProject.projectId,
      { data: stlBytes, filename: 'part.stl', contentType: 'application/octet-stream' },
      'stl',
      'stl',
    );
    const stlAsset = cadAssetOf(stlUpload);

    const svgUpload = await uploadCadAsset(
      alice,
      aliceProject.projectId,
      { data: buildValidSvg(), filename: 'cutout.svg', contentType: 'image/svg+xml' },
      'svg',
      'svg',
    );
    const svgAsset = cadAssetOf(svgUpload);

    const bobStlUpload = await uploadCadAsset(
      bob,
      bobProject.projectId,
      { data: stlBytes, filename: 'foreign.stl', contentType: 'application/octet-stream' },
      'stl',
      'stl',
    );
    const bobStlAsset = cadAssetOf(bobStlUpload);

    // Valid cad_import version
    const createdVersion = await alice
      .post(`/api/projects/${aliceProject.projectId}/versions`)
      .send({
        scadCode: `import("cad_${stlAsset.cadAssetId}.stl");`,
        source: 'cad_import',
        prompt: null,
      });
    assert.equal(createdVersion.status, 201);
    const version = versionOf(createdVersion);
    assert.equal(version.source, 'cad_import');
    assert.deepEqual(version.cadAssets, [
      {
        cadAssetId: stlAsset.cadAssetId,
        filename: `cad_${stlAsset.cadAssetId}.stl`,
        storedFormat: 'stl',
      },
    ]);

    const fetchedVersion = await alice.get(
      `/api/projects/${aliceProject.projectId}/versions/${version.versionId}`,
    );
    assert.equal(fetchedVersion.status, 200);
    assert.deepEqual(versionOf(fetchedVersion).cadAssets, version.cadAssets);

    const fetchedProject = await alice.get(`/api/projects/${aliceProject.projectId}`);
    assert.equal(fetchedProject.status, 200);
    assert.deepEqual(projectOf(fetchedProject).latestVersion.cadAssets, version.cadAssets);

    // Reject foreign asset, wrong extension, and nonexistent asset -> 400
    assertErrorJson(
      await alice.post(`/api/projects/${aliceProject.projectId}/versions`).send({
        scadCode: `import("cad_${bobStlAsset.cadAssetId}.stl");`,
        source: 'cad_import',
        prompt: null,
      }),
      400,
    );
    assertErrorJson(
      await alice.post(`/api/projects/${aliceProject.projectId}/versions`).send({
        scadCode: `import("cad_${svgAsset.cadAssetId}.stl");`,
        source: 'cad_import',
        prompt: null,
      }),
      400,
    );
    assertErrorJson(
      await alice.post(`/api/projects/${aliceProject.projectId}/versions`).send({
        scadCode: 'import("cad_999999.stl");',
        source: 'cad_import',
        prompt: null,
      }),
      400,
    );

    // Deleting project cascades cleanly (DELETE /api/projects/:projectId -> 200 { ok: true })
    const deleted = await alice.delete(`/api/projects/${aliceProject.projectId}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    assertErrorJson(await alice.get(`/api/cad-assets/${stlAsset.cadAssetId}`), 404);
    assertErrorJson(await alice.get(`/api/cad-assets/${svgAsset.cadAssetId}`), 404);
    assert.equal(await countRowsWhere(pool, 'cad_assets', 'project_id', aliceProject.projectId), 0);
    assert.equal(await countRowsWhere(pool, 'version_cad_assets', 'version_id', version.versionId), 0);
  });

  it('copies CAD assets and rewrites SCAD IDs on remix and preserves them after original deletion', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const source = await createProject(alice, 'Remixed CAD Part');

    const stlBytes = buildBoxStl(0, 0, 0, 10, 20, 30);
    const svgBytes = buildValidSvg();
    const stlAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        source.projectId,
        { data: stlBytes, filename: 'base.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
    );
    const svgAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        source.projectId,
        { data: svgBytes, filename: 'etch.svg', contentType: 'image/svg+xml' },
        'svg',
        'svg',
      ),
    );

    const saved = versionOf(
      await alice.post(`/api/projects/${source.projectId}/versions`).send({
        scadCode: [
          'difference() {',
          `  import("cad_${stlAsset.cadAssetId}.stl");`,
          `  translate([2, 2, 28]) linear_extrude(height = 4) import("cad_${svgAsset.cadAssetId}.svg", dpi = 96);`,
          '}',
        ].join('\n'),
        source: 'cad_import',
        prompt: null,
      }),
    );

    await alice.patch(`/api/projects/${source.projectId}`).send({ visibility: 'public' });

    const remixResponse = await bob
      .post(`/api/projects/${source.projectId}/remix`)
      .send({ versionId: saved.versionId });
    assert.equal(remixResponse.status, 201);
    const remix = projectOf(remixResponse);

    assert.equal(remix.latestVersion.cadAssets.length, 2);
    const copiedStl = remix.latestVersion.cadAssets.find((item) => item.storedFormat === 'stl');
    const copiedSvg = remix.latestVersion.cadAssets.find((item) => item.storedFormat === 'svg');
    assert.ok(copiedStl !== undefined);
    assert.ok(copiedSvg !== undefined);
    assert.notEqual(copiedStl.cadAssetId, stlAsset.cadAssetId);
    assert.notEqual(copiedSvg.cadAssetId, svgAsset.cadAssetId);
    assert.ok(remix.latestVersion.scadCode.includes(`cad_${copiedStl.cadAssetId}.stl`));
    assert.ok(remix.latestVersion.scadCode.includes(`cad_${copiedSvg.cadAssetId}.svg`));
    assert.equal(remix.latestVersion.scadCode.includes(`cad_${stlAsset.cadAssetId}.stl`), false);
    assert.equal(remix.latestVersion.scadCode.includes(`cad_${svgAsset.cadAssetId}.svg`), false);

    // Delete original project; remixed CAD assets remain completely intact
    const deleted = await alice.delete(`/api/projects/${source.projectId}`);
    assert.equal(deleted.status, 200);

    const fetchedCopiedStl = await bob.get(`/api/cad-assets/${copiedStl.cadAssetId}`);
    assert.equal(fetchedCopiedStl.status, 200);
    assert.ok((fetchedCopiedStl.body as Buffer).equals(stlBytes));

    const fetchedCopiedSvg = await bob.get(`/api/cad-assets/${copiedSvg.cadAssetId}`);
    assert.equal(fetchedCopiedSvg.status, 200);
    assert.ok((fetchedCopiedSvg.body as Buffer).equals(svgBytes));
  });

  it('passes CAD geometry metadata to AI, validates cadAssetIds, and rejects hallucinated CAD filenames', async () => {
    const recorded: RecordedAiRequest[] = [];
    let replyText = '';
    const stubbedApp = createTestAppWithAi(
      pool,
      stubChatReply(() => replyText, recorded),
      TEST_AI_TIMEOUT_MS,
    );

    const alice = await signUp(stubbedApp, 'alice');
    const bob = await signUp(stubbedApp, 'bob');
    await configureAi(alice);
    const aliceProject = await createProject(alice, 'AI CAD');
    const bobProject = await createProject(bob, 'Bob CAD');

    const stlAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        aliceProject.projectId,
        {
          data: buildBoxStl(0, 0, 0, 10, 20, 30),
          filename: 'housing.step',
          contentType: 'application/octet-stream',
        },
        'stl',
        'step',
      ),
    );
    const bobAsset = cadAssetOf(
      await uploadCadAsset(
        bob,
        bobProject.projectId,
        {
          data: buildBoxStl(0, 0, 0, 5, 5, 5),
          filename: 'bob.stl',
          contentType: 'application/octet-stream',
        },
        'stl',
        'stl',
      ),
    );

    // Foreign cadAssetIds -> 400; > 6 cadAssetIds -> 400
    assertErrorJson(
      await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
        prompt: 'Use foreign asset',
        cadAssetIds: [bobAsset.cadAssetId],
      }),
      400,
    );
    assertErrorJson(
      await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
        prompt: 'Too many assets',
        cadAssetIds: [1, 2, 3, 4, 5, 6, 7],
      }),
      400,
    );

    // Valid AI request with cadAssetIds includes filename, format, mm dims, bbox, and tris
    replyText = [
      '```openscad',
      'difference() {',
      `  import("cad_${stlAsset.cadAssetId}.stl");`,
      '  translate([5, 10, -1]) cylinder(h = 35, r = 2, $fn = 16);',
      '}',
      '```',
    ].join('\n');

    const generated = await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
      prompt: 'Drill a 4mm hole through the center',
      cadAssetIds: [stlAsset.cadAssetId],
    });
    assert.equal(generated.status, 201);
    const version = versionOf(generated);
    assert.equal(version.source, 'ai');
    assert.deepEqual(version.cadAssets, [
      {
        cadAssetId: stlAsset.cadAssetId,
        filename: `cad_${stlAsset.cadAssetId}.stl`,
        storedFormat: 'stl',
      },
    ]);

    assert.equal(recorded.length, 1);
    const userMessage = recorded[0].payload.messages[1].content as string;
    assert.ok(userMessage.includes(`cad_${stlAsset.cadAssetId}.stl`));
    assert.ok(userMessage.includes('step'));
    assert.ok(userMessage.includes('10x20x30 mm'));
    assert.ok(userMessage.includes('bbox [0..10, 0..20, 0..30]'));
    assert.ok(userMessage.includes('12 tris'));

    // Hallucinated cad_999999.stl -> 502 + logged error in ai_requests
    replyText = '```openscad\nimport("cad_999999.stl");\n```';
    const hallucinated = await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
      prompt: 'Hallucinate a CAD asset',
    });
    assertErrorJson(hallucinated, 502);

    const errorRows = await pool.query<AiRequestRow>(
      `SELECT status, version_id, error_message
       FROM ai_requests
       WHERE project_id = $1 AND status = 'error'`,
      [aliceProject.projectId],
    );
    assert.equal(errorRows.rows.length, 1);
    assert.equal(errorRows.rows[0].version_id, null);
    assert.ok((errorRows.rows[0].error_message as string).includes('cad_999999.stl'));
  });

  it('compiles uploaded STL, SVG, and DXF assets via real @lofcz/openscad-wasm Manifold CSG', async () => {
    const alice = await signUp(app, 'alice');
    const project = await createProject(alice, 'WASM CAD Compile');

    const stlAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        {
          data: buildBoxStl(0, 0, 0, 10, 20, 30),
          filename: 'box.stl',
          contentType: 'application/octet-stream',
        },
        'stl',
        'stl',
      ),
    );
    const svgAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: buildValidSvg(), filename: 'rect.svg', contentType: 'image/svg+xml' },
        'svg',
        'svg',
      ),
    );
    const dxfAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: buildValidDxf(), filename: 'square.dxf', contentType: 'application/dxf' },
        'dxf',
        'dxf',
      ),
    );

    const fetchedStl = await alice.get(`/api/cad-assets/${stlAsset.cadAssetId}`);
    assert.equal(fetchedStl.status, 200);
    const stlOutput = await compileWithOpenScad(
      `difference() { import("cad_${stlAsset.cadAssetId}.stl"); translate([5, 10, -1]) cylinder(h = 35, r = 2, $fn = 16); }`,
      [{ filename: `cad_${stlAsset.cadAssetId}.stl`, data: new Uint8Array(fetchedStl.body as Buffer) }],
    );
    assert.ok(
      readStlTriangleCount(stlOutput) > 12,
      'CSG cylinder difference on 12-triangle box must produce > 12 triangles',
    );

    const fetchedSvg = await alice.get(`/api/cad-assets/${svgAsset.cadAssetId}`);
    assert.equal(fetchedSvg.status, 200);
    const svgOutput = await compileWithOpenScad(
      `linear_extrude(height = 4) import("cad_${svgAsset.cadAssetId}.svg", dpi = 96);`,
      [{ filename: `cad_${svgAsset.cadAssetId}.svg`, data: new Uint8Array(fetchedSvg.body as Buffer) }],
    );
    assert.ok(readStlTriangleCount(svgOutput) > 0, 'extruded SVG must produce non-empty triangles');

    const fetchedDxf = await alice.get(`/api/cad-assets/${dxfAsset.cadAssetId}`);
    assert.equal(fetchedDxf.status, 200);
    const dxfOutput = await compileWithOpenScad(
      `linear_extrude(height = 4) import("cad_${dxfAsset.cadAssetId}.dxf");`,
      [{ filename: `cad_${dxfAsset.cadAssetId}.dxf`, data: new Uint8Array(fetchedDxf.body as Buffer) }],
    );
    assert.ok(readStlTriangleCount(dxfOutput) > 0, 'extruded DXF must produce non-empty triangles');
  });

  it('uploads and serves CAD asset thumbnails with PNG validation, privacy 404, and version thumbnail fallback', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const project = await createProject(alice, 'CAD Thumbnails');

    const stlBytes = buildBoxStl(0, 0, 0, 10, 20, 30);
    const directAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: stlBytes, filename: 'direct.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
    );
    assert.equal(directAsset.hasThumbnail, false);

    const directThumbUrl = `/api/cad-assets/${directAsset.cadAssetId}/thumbnail`;
    const missingThumbUrl = '/api/cad-assets/999999/thumbnail';

    // No thumbnail yet -> 404 JSON
    const beforeThumb = await alice.get(directThumbUrl);
    assertErrorJson(beforeThumb, 404);
    assert.deepEqual(beforeThumb.body, { error: 'Thumbnail not found' });

    const validPng = buildMinimalPng(160, 120, 'cad-direct');
    const oversizedDimPng = buildMinimalPng(2049, 120, 'too-wide');

    // Auth & ownership on PUT
    assertErrorJson(
      await request(app)
        .put(directThumbUrl)
        .attach('file', validPng, { filename: 'thumb.png', contentType: 'image/png' }),
      401,
    );
    const bobPutPrivate = await bob
      .put(directThumbUrl)
      .attach('file', validPng, { filename: 'thumb.png', contentType: 'image/png' });
    const missingPut = await alice
      .put(missingThumbUrl)
      .attach('file', validPng, { filename: 'thumb.png', contentType: 'image/png' });
    assertErrorJson(bobPutPrivate, 404);
    assertErrorJson(missingPut, 404);
    assert.deepEqual(bobPutPrivate.body, { error: 'CAD asset not found' });
    assert.deepEqual(missingPut.body, { error: 'CAD asset not found' });

    // Reject non-PNG and oversized PNG dimensions -> 400
    assertErrorJson(
      await alice
        .put(directThumbUrl)
        .attach('file', Buffer.from('not-a-png', 'utf8'), {
          filename: 'bad.png',
          contentType: 'image/png',
        }),
      400,
    );
    assertErrorJson(
      await alice
        .put(directThumbUrl)
        .attach('file', oversizedDimPng, { filename: 'wide.png', contentType: 'image/png' }),
      400,
    );

    // Owner uploads valid PNG -> 200 { ok: true }
    const uploadedThumb = await alice
      .put(directThumbUrl)
      .attach('file', validPng, { filename: 'thumb.png', contentType: 'image/png' });
    assert.equal(uploadedThumb.status, 200);
    assert.deepEqual(uploadedThumb.body, { ok: true });

    // List now reports hasThumbnail: true
    const listedAfterPut = cadAssetsOf(
      await alice.get(`/api/projects/${project.projectId}/cad-assets`),
    );
    assert.equal(listedAfterPut[0].hasThumbnail, true);

    // Owner can GET thumbnail; private non-owner & anon receive anti-oracle 404
    const ownerThumb = await alice.get(directThumbUrl);
    assert.equal(ownerThumb.status, 200);
    assert.equal(ownerThumb.headers['content-type'], 'image/png');
    assert.equal(ownerThumb.headers['x-content-type-options'], 'nosniff');
    assert.ok(Buffer.isBuffer(ownerThumb.body));
    assert.ok((ownerThumb.body as Buffer).equals(validPng));

    const bobGetPrivate = await bob.get(directThumbUrl);
    const anonGetPrivate = await request(app).get(directThumbUrl);
    const missingGet = await request(app).get(missingThumbUrl);
    assertErrorJson(bobGetPrivate, 404);
    assertErrorJson(anonGetPrivate, 404);
    assertErrorJson(missingGet, 404);
    assert.deepEqual(bobGetPrivate.body, { error: 'Thumbnail not found' });
    assert.deepEqual(anonGetPrivate.body, { error: 'Thumbnail not found' });
    assert.deepEqual(missingGet.body, { error: 'Thumbnail not found' });

    // Fallback: second CAD asset with NULL thumbnail falls back to earliest referencing version thumbnail
    const fallbackAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: stlBytes, filename: 'fallback.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
    );
    const version1 = versionOf(
      await alice.post(`/api/projects/${project.projectId}/versions`).send({
        scadCode: `import("cad_${fallbackAsset.cadAssetId}.stl");`,
        source: 'cad_import',
        prompt: null,
      }),
    );
    const version2 = versionOf(
      await alice.post(`/api/projects/${project.projectId}/versions`).send({
        scadCode: `translate([1,0,0]) import("cad_${fallbackAsset.cadAssetId}.stl");`,
        source: 'manual',
        prompt: null,
      }),
    );

    const earliestVersionPng = buildMinimalPng(160, 120, 'earliest-version');
    const laterVersionPng = buildMinimalPng(160, 120, 'later-version');
    assert.equal(
      (
        await alice
          .put(`/api/projects/${project.projectId}/versions/${version1.versionId}/thumbnail`)
          .attach('thumbnail', earliestVersionPng, {
            filename: 'v1.png',
            contentType: 'image/png',
          })
      ).status,
      200,
    );
    assert.equal(
      (
        await alice
          .put(`/api/projects/${project.projectId}/versions/${version2.versionId}/thumbnail`)
          .attach('thumbnail', laterVersionPng, {
            filename: 'v2.png',
            contentType: 'image/png',
          })
      ).status,
      200,
    );

    const listWithFallback = cadAssetsOf(
      await alice.get(`/api/projects/${project.projectId}/cad-assets`),
    );
    const listedFallback = listWithFallback.find(
      (item) => item.cadAssetId === fallbackAsset.cadAssetId,
    );
    assert.ok(listedFallback !== undefined);
    assert.equal(listedFallback.hasThumbnail, true);

    const fallbackThumbRes = await alice.get(
      `/api/cad-assets/${fallbackAsset.cadAssetId}/thumbnail`,
    );
    assert.equal(fallbackThumbRes.status, 200);
    assert.equal(fallbackThumbRes.headers['content-type'], 'image/png');
    assert.ok((fallbackThumbRes.body as Buffer).equals(earliestVersionPng));

    // Publishing makes both direct and fallback thumbnails viewable by public viewers; PUT still 404 for Bob
    await alice.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });
    const publicDirect = await request(app).get(directThumbUrl);
    assert.equal(publicDirect.status, 200);
    assert.ok((publicDirect.body as Buffer).equals(validPng));

    const publicFallback = await bob.get(
      `/api/cad-assets/${fallbackAsset.cadAssetId}/thumbnail`,
    );
    assert.equal(publicFallback.status, 200);
    assert.ok((publicFallback.body as Buffer).equals(earliestVersionPng));

    const bobPutPublic = await bob
      .put(directThumbUrl)
      .attach('file', validPng, { filename: 'thumb.png', contentType: 'image/png' });
    assertErrorJson(bobPutPublic, 404);
    assert.deepEqual(bobPutPublic.body, { error: 'CAD asset not found' });
  });

  it('deletes unused CAD assets for owners and blocks deletion of referenced CAD assets with 409', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const project = await createProject(alice, 'CAD Deletion');
    const stlBytes = buildBoxStl(0, 0, 0, 10, 20, 30);

    const unusedAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: stlBytes, filename: 'unused.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
    );
    const usedAsset = cadAssetOf(
      await uploadCadAsset(
        alice,
        project.projectId,
        { data: stlBytes, filename: 'used.stl', contentType: 'application/octet-stream' },
        'stl',
        'stl',
      ),
    );

    const refVersion = await alice.post(`/api/projects/${project.projectId}/versions`).send({
      scadCode: `import("cad_${usedAsset.cadAssetId}.stl");`,
      source: 'cad_import',
      prompt: null,
    });
    assert.equal(refVersion.status, 201);

    // Anonymous -> 401
    assertErrorJson(await request(app).delete(`/api/cad-assets/${unusedAsset.cadAssetId}`), 401);

    // Non-owner -> anti-oracle 404 matching missing ID
    const bobDeletePrivate = await bob.delete(`/api/cad-assets/${unusedAsset.cadAssetId}`);
    const missingDelete = await alice.delete('/api/cad-assets/999999');
    assertErrorJson(bobDeletePrivate, 404);
    assertErrorJson(missingDelete, 404);
    assert.deepEqual(bobDeletePrivate.body, { error: 'CAD asset not found' });
    assert.deepEqual(missingDelete.body, { error: 'CAD asset not found' });

    // Publish project: non-owner STILL gets 404 on DELETE
    await alice.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });
    const bobDeletePublic = await bob.delete(`/api/cad-assets/${unusedAsset.cadAssetId}`);
    assertErrorJson(bobDeletePublic, 404);
    assert.deepEqual(bobDeletePublic.body, { error: 'CAD asset not found' });

    // Owner deleting referenced CAD asset -> 409 Conflict
    const conflictRes = await alice.delete(`/api/cad-assets/${usedAsset.cadAssetId}`);
    assertErrorJson(conflictRes, 409);
    assert.equal(
      conflictRes.body.error,
      'Cannot delete CAD file while it is referenced by a project version',
    );
    assert.equal((await alice.get(`/api/cad-assets/${usedAsset.cadAssetId}`)).status, 200);

    // Owner deleting unused CAD asset -> 200 { ok: true }
    const deleteRes = await alice.delete(`/api/cad-assets/${unusedAsset.cadAssetId}`);
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(deleteRes.body, { ok: true });
    assertErrorJson(await alice.get(`/api/cad-assets/${unusedAsset.cadAssetId}`), 404);

    const remaining = cadAssetsOf(
      await alice.get(`/api/projects/${project.projectId}/cad-assets`),
    );
    assert.deepEqual(
      remaining.map((item) => item.cadAssetId),
      [usedAsset.cadAssetId],
    );
  });
});
