import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { DatabaseError, Pool } from 'pg';
import request from 'supertest';
import {
  convertCadFile,
  generateCadImportScad,
  type CadImportTransform,
} from '../../client/src/lib/cadConverter';
import { extractCadAssetReferences } from '../../client/src/lib/scadCadRefs';
import { ScadParser } from '../services/scadParser';
import {
  createTestApp,
  createTestAppWithAi,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'm7-challenge-pass';
const TEST_AI_TIMEOUT_MS = 180000;
const BASE_URL = 'https://llm.example.com/v1';
const MODEL = 'printsmith-m7-audit';
const API_KEY = 'sk-m7-audit-secret';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const DEFAULT_TRANSFORM: CadImportTransform = {
  scaleFactor: 1,
  rotateYUpToZUp: false,
  centerOnBuildPlate: true,
};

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

function noopProgress(_status: string): void {
  // Progress updates are ignored in headless unit probes.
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

function makeClientFile(bytes: Uint8Array | string, filename: string, mimeType: string): File {
  const part = typeof bytes === 'string' ? bytes : Buffer.from(bytes);
  return new File([part], filename, { type: mimeType });
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildMinimalPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IEND', Buffer.alloc(0))]);
}

function buildSingleTriangleStl(
  v0: [number, number, number],
  v1: [number, number, number],
  v2: [number, number, number],
): Buffer {
  const buffer = Buffer.alloc(84 + 50);
  buffer.write('PrintSmith challenge STL', 0, 'ascii');
  buffer.writeUInt32LE(1, 80);
  buffer.writeFloatLE(0, 84);
  buffer.writeFloatLE(0, 88);
  buffer.writeFloatLE(1, 92);
  buffer.writeFloatLE(v0[0], 96);
  buffer.writeFloatLE(v0[1], 100);
  buffer.writeFloatLE(v0[2], 104);
  buffer.writeFloatLE(v1[0], 108);
  buffer.writeFloatLE(v1[1], 112);
  buffer.writeFloatLE(v1[2], 116);
  buffer.writeFloatLE(v2[0], 120);
  buffer.writeFloatLE(v2[1], 124);
  buffer.writeFloatLE(v2[2], 128);
  return buffer;
}

function buildQuadCubeOff(): Buffer {
  return Buffer.from(
    [
      'OFF',
      '8 6 0',
      '0 0 0',
      '10 0 0',
      '10 10 0',
      '0 10 0',
      '0 0 10',
      '10 0 10',
      '10 10 10',
      '0 10 10',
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

function buildEmbeddedTriangleGltfWithExternalImage(imageUri: string): string {
  const positions = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]);
  const b64 = Buffer.from(positions.buffer).toString('base64');
  return JSON.stringify({
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [
      {
        uri: `data:application/octet-stream;base64,${b64}`,
        byteLength: positions.byteLength,
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [10, 10, 0],
      },
    ],
    images: [{ uri: imageUri }],
  });
}

function buildGlbWithExternalBufferUri(externalUri: string): Uint8Array {
  const jsonText = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ uri: externalUri, byteLength: 36 }],
  });
  const paddedLength = Math.ceil(Buffer.byteLength(jsonText, 'utf8') / 4) * 4;
  const jsonChunk = Buffer.alloc(paddedLength, 0x20);
  jsonChunk.write(jsonText, 0, 'utf8');

  const header = Buffer.alloc(12 + 8);
  header.writeUInt32LE(0x46546c67, 0); // 'glTF'
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonChunk.byteLength, 8);
  header.writeUInt32LE(jsonChunk.byteLength, 12);
  header.writeUInt32LE(0x4e4f534a, 16); // 'JSON'

  return new Uint8Array(Buffer.concat([header, jsonChunk]));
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

async function uploadCad(
  caller: request.Agent,
  projectId: number,
  data: Buffer,
  filename: string,
  storedFormat: string,
  sourceFormat: string,
): Promise<request.Response> {
  return await caller
    .post(`/api/projects/${projectId}/cad-assets`)
    .field('storedFormat', storedFormat)
    .field('sourceFormat', sourceFormat)
    .attach('file', data, { filename, contentType: 'application/octet-stream' });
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

describe('Milestone 7 adversarial challenge', () => {
  let pool: Pool;
  let app: Express;
  const scadParser = new ScadParser();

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

  describe('1. SVG active-content, XXE/DOCTYPE, external-URI & root validation', () => {
    it('accepts BOM-prefixed and XML-declaration SVGs and blocks baseline script/event/foreignObject payloads', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'SVG Baseline');

      const validVariants = [
        '\uFEFF<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
        '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
      ];

      for (const [idx, svgText] of validVariants.entries()) {
        const serverRes = await uploadCad(
          alice,
          project.projectId,
          Buffer.from(svgText, 'utf8'),
          `valid_${idx}.svg`,
          'svg',
          'svg',
        );
        assert.equal(serverRes.status, 201);

        const clientRes = await convertCadFile(
          makeClientFile(svgText, `valid_${idx}.svg`, 'image/svg+xml'),
          DEFAULT_TRANSFORM,
          noopProgress,
        );
        assert.equal(clientRes.kind, 'asset');
      }

      const blockedPayloads = [
        '<svg xmlns="http://www.w3.org/2000/svg"><ScRiPt>1</ScRiPt></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><animate onbegin="1"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" ONLOAD = "1"/>',
        '<svg xmlns="http://www.w3.org/2000/svg"><a xlink:href="javascript:1">x</a></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><b>x</b></foreignObject></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg">\u0000</svg>',
      ];

      for (const [idx, badSvg] of blockedPayloads.entries()) {
        assertErrorJson(
          await uploadCad(
            alice,
            project.projectId,
            Buffer.from(badSvg, 'utf8'),
            `bad_${idx}.svg`,
            'svg',
            'svg',
          ),
          400,
        );
        await assert.rejects(
          async () => {
            await convertCadFile(
              makeClientFile(badSvg, `bad_${idx}.svg`, 'image/svg+xml'),
              DEFAULT_TRANSFORM,
              noopProgress,
            );
          },
          Error,
        );
      }

      // Invalid UTF-8 byte sequence -> 400 on server and Error on client
      const invalidUtf8 = Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x20, 0xff, 0xfe, 0x3e]);
      assertErrorJson(
        await uploadCad(alice, project.projectId, invalidUtf8, 'badutf8.svg', 'svg', 'svg'),
        400,
      );
      await assert.rejects(
        async () => {
          await convertCadFile(
            makeClientFile(invalidUtf8, 'badutf8.svg', 'image/svg+xml'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
        },
        Error,
      );
    });

    it('BUG probe: blocks XML-namespaced script/foreignObject, entity-obfuscated javascript:, data:text/html, DOCTYPE/ENTITY, external hrefs, and non-root <svg> on both server and client', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'SVG Bypass Probes');

      const bypassPayloads: { label: string; content: string }[] = [
        {
          label: 'namespaced <svg:script>',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script>1</svg:script></svg>',
        },
        {
          label: 'namespaced <svg:foreignObject>',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:foreignObject><div>x</div></svg:foreignObject></svg>',
        },
        {
          label: 'entity-obfuscated java&#x0a;script:',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg"><a href="java&#x0a;script:void(0)"><rect width="5" height="5"/></a></svg>',
        },
        {
          label: 'numeric-entity &#106;avascript:',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:void(0)"><rect width="5" height="5"/></a></svg>',
        },
        {
          label: 'data:text/html active URI',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,<p>x</p>"><rect width="5" height="5"/></a></svg>',
        },
        {
          label: 'DOCTYPE / ENTITY XML expansion',
          content:
            '<!DOCTYPE svg [ <!ENTITY benign "5"> ]><svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></svg>',
        },
        {
          label: 'external http:// <use> / <image> reference',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="http://example.invalid/ external.png" width="5" height="5"/></svg>',
        },
        {
          label: '<svg> inside comment in non-SVG text',
          content: '<!-- <svg> --> plain text document without root svg',
        },
        {
          label: 'HTML document wrapping nested <svg>',
          content: '<html><body><h1>Not an SVG root</h1><svg width="5" height="5"></svg></body></html>',
        },
        {
          label: 'whitespace-before-colon javascript : on client',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript :void(0)"><rect width="5" height="5"/></a></svg>',
        },
      ];

      const failures: string[] = [];
      for (const [idx, probe] of bypassPayloads.entries()) {
        const res = await uploadCad(
          alice,
          project.projectId,
          Buffer.from(probe.content, 'utf8'),
          `probe_${idx}.svg`,
          'svg',
          'svg',
        );
        if (res.status !== 400) {
          failures.push(`server accepted ${probe.label} (HTTP ${res.status})`);
        }

        let clientRejected = false;
        try {
          await convertCadFile(
            makeClientFile(probe.content, `probe_${idx}.svg`, 'image/svg+xml'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
        } catch {
          clientRejected = true;
        }
        if (!clientRejected) {
          failures.push(`client convertCadFile accepted ${probe.label}`);
        }
      }

      assert.deepEqual(failures, []);
    });
  });

  describe('2. Format confusion & STL / OFF / DXF / glTF / SCAD parser fuzzing', () => {
    it('rejects binary STL, OFF, and DXF boundary violations on server', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Parser Boundaries');

      // 83-byte STL
      assertErrorJson(
        await uploadCad(alice, project.projectId, Buffer.alloc(83), '83b.stl', 'stl', 'stl'),
        400,
      );

      // 84-byte 0-triangle STL
      const zeroTri = Buffer.alloc(84);
      zeroTri.writeUInt32LE(0, 80);
      assertErrorJson(
        await uploadCad(alice, project.projectId, zeroTri, '0tri.stl', 'stl', 'stl'),
        400,
      );

      // triangleCount = 500001
      const overMaxTri = Buffer.alloc(84);
      overMaxTri.writeUInt32LE(500001, 80);
      assertErrorJson(
        await uploadCad(alice, project.projectId, overMaxTri, '500001.stl', 'stl', 'stl'),
        400,
      );

      // triangleCount = 0xffffffff
      const uintMaxTri = Buffer.alloc(84);
      uintMaxTri.writeUInt32LE(0xffffffff, 80);
      assertErrorJson(
        await uploadCad(alice, project.projectId, uintMaxTri, 'uintmax.stl', 'stl', 'stl'),
        400,
      );

      // ASCII STL uploaded directly as storedFormat: 'stl'
      const asciiStl = Buffer.from(
        [
          'solid ascii_cube',
          '  facet normal 0 0 1',
          '    outer loop',
          '      vertex 0 0 0',
          '      vertex 1 0 0',
          '      vertex 0 1 0',
          '    endloop',
          '  endfacet',
          'endsolid ascii_cube',
        ].join('\n'),
        'utf8',
      );
      assertErrorJson(
        await uploadCad(alice, project.projectId, asciiStl, 'ascii.stl', 'stl', 'stl'),
        400,
      );

      // Non-finite STL coordinates (+Infinity and -Infinity)
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          buildSingleTriangleStl([Number.POSITIVE_INFINITY, 0, 0], [1, 0, 0], [0, 1, 0]),
          'inf.stl',
          'stl',
          'stl',
        ),
        400,
      );
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          buildSingleTriangleStl([0, Number.NEGATIVE_INFINITY, 0], [1, 0, 0], [0, 1, 0]),
          'neginf.stl',
          'stl',
          'stl',
        ),
        400,
      );

      // OFF edge cases: scientific count 1e5, negative count, >500000 vertices/faces, truncated, ±1e308 overflow
      const invalidOffPayloads = [
        'OFF\n1e5 1 0\n',
        'OFF\n-3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n',
        'OFF\n500001 1 0\n',
        'OFF\n3 500001 0\n',
        'OFF\n3 2 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n',
        'OFF\n3 1 0\n-1e308 0 0\n1e308 0 0\n0 1 0\n3 0 1 2\n',
        'OFF\n3 1 0\nNaN 0 0\n1 0 0\n0 1 0\n3 0 1 2\n',
      ];
      for (const [idx, offText] of invalidOffPayloads.entries()) {
        assertErrorJson(
          await uploadCad(
            alice,
            project.projectId,
            Buffer.from(offText, 'utf8'),
            `bad_${idx}.off`,
            'off',
            'off',
          ),
          400,
        );
      }

      // DXF edge cases on server: EOF before SECTION, missing EOF, NUL byte, invalid UTF-8
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          Buffer.from('0\nEOF\n0\nSECTION\n2\nENTITIES\n0\nENDSEC\n', 'utf8'),
          'eof_first.dxf',
          'dxf',
          'dxf',
        ),
        400,
      );
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          Buffer.from('0\nSECTION\n2\nENTITIES\n0\nENDSEC\n', 'utf8'),
          'no_eof.dxf',
          'dxf',
          'dxf',
        ),
        400,
      );
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          Buffer.from('0\nSECTION\n\u0000\n0\nEOF\n', 'utf8'),
          'nul.dxf',
          'dxf',
          'dxf',
        ),
        400,
      );
      assertErrorJson(
        await uploadCad(
          alice,
          project.projectId,
          Buffer.from([0x30, 0x0a, 0xff, 0xfe, 0x0a]),
          'badutf8.dxf',
          'dxf',
          'dxf',
        ),
        400,
      );
    });

    it('BUG probe: POST /api/projects/:id/cad-assets rejects mismatched sourceFormat vs storedFormat combinations', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Format Confusion');

      const validStl = buildSingleTriangleStl([0, 0, 0], [10, 0, 0], [0, 10, 0]);
      const validSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
        'utf8',
      );

      // 2D vector sourceFormat ('svg') paired with 3D mesh storedFormat ('stl')
      const svgAsStl = await uploadCad(
        alice,
        project.projectId,
        validStl,
        'confused.svg',
        'stl',
        'svg',
      );
      // 3D B-Rep sourceFormat ('step') paired with 2D vector storedFormat ('svg')
      const stepAsSvg = await uploadCad(
        alice,
        project.projectId,
        validSvg,
        'confused.step',
        'svg',
        'step',
      );
      // Native OFF sourceFormat ('off') paired with storedFormat ('stl')
      const offAsStl = await uploadCad(
        alice,
        project.projectId,
        validStl,
        'confused.off',
        'stl',
        'off',
      );

      assertErrorJson(svgAsStl, 400);
      assertErrorJson(stepAsSvg, 400);
      assertErrorJson(offAsStl, 400);
    });

    it('BUG probe: server OFF validator counts triangulated faces (polygonVertices - 2), enforces MAX_MESH_TRIANGLES on n-gons, and rejects trailing garbage', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'OFF Triangulation');
      const failures: string[] = [];

      // 6 quad faces on a cube = 12 triangles (client cadConverter reports 12; server currently reports 6)
      const quadCubeRes = await uploadCad(
        alice,
        project.projectId,
        buildQuadCubeOff(),
        'cube.off',
        'off',
        'off',
      );
      if (quadCubeRes.status !== 201 || cadAssetOf(quadCubeRes).triangleCount !== 12) {
        failures.push(
          `6-quad cube OFF reported triangleCount=${cadAssetOf(quadCubeRes).triangleCount} (expected 12)`,
        );
      }

      // Single face with 500,004 vertices = 500,002 triangles (> MAX_MESH_TRIANGLES = 500,000) while faceCount = 1!
      const repeatedCorners = Array.from({ length: 166668 }, () => '0 1 2').join(' ');
      const ngonBypassOff = Buffer.from(
        ['OFF', '3 1 0', '0 0 0', '1 0 0', '0 1 0', `500004 ${repeatedCorners}`].join('\n'),
        'utf8',
      );
      const ngonRes = await uploadCad(
        alice,
        project.projectId,
        ngonBypassOff,
        'ngon_dos.off',
        'off',
        'off',
      );
      if (ngonRes.status !== 400) {
        failures.push(
          `500,004-gon OFF (500,002 triangles) bypassed MAX_MESH_TRIANGLES with HTTP ${ngonRes.status} (reported triangleCount=${cadAssetOf(ngonRes).triangleCount})`,
        );
      }

      // Trailing unparsed garbage after declared faceCount
      const trailingGarbageOff = Buffer.from(
        ['OFF', '3 1 0', '0 0 0', '1 0 0', '0 1 0', '3 0 1 2', 'CORRUPT TRAILING LINE'].join('\n'),
        'utf8',
      );
      const trailingRes = await uploadCad(
        alice,
        project.projectId,
        trailingGarbageOff,
        'trailing.off',
        'off',
        'off',
      );
      if (trailingRes.status !== 400) {
        failures.push(`OFF with trailing garbage accepted with HTTP ${trailingRes.status}`);
      }

      assert.deepEqual(failures, []);
    });

    it('BUG probe: client convertCadFile rejects ±1e308 OFF bbox overflow, aligns OFF header rules with server, and rejects reversed/prose DXF markers', async () => {
      const failures: string[] = [];

      // 1. ±1e308 OFF coordinates produce sizeX = Infinity on client
      const overflowOff = 'OFF\n3 1 0\n-1e308 0 0\n1e308 0 0\n0 1 0\n3 0 1 2\n';
      try {
        const res = await convertCadFile(
          makeClientFile(overflowOff, 'overflow.off', 'text/plain'),
          DEFAULT_TRANSFORM,
          noopProgress,
        );
        if (res.kind === 'asset' && !Number.isFinite(res.sizeX)) {
          failures.push(`convertCadFile returned non-finite OFF sizeX=${res.sizeX}`);
        } else {
          failures.push('convertCadFile accepted ±1e308 OFF overflow');
        }
      } catch {
        // Expected rejection.
      }

      // 2. Scientific notation count ('3e0') or missing edge count ('3 1') accepted on client, rejected on server
      for (const badHeaderOff of [
        'OFF\n3e0 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n',
        'OFF\n3 1\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n',
      ]) {
        try {
          await convertCadFile(
            makeClientFile(badHeaderOff, 'badheader.off', 'text/plain'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
          failures.push(`convertCadFile accepted non-standard OFF counts: ${JSON.stringify(badHeaderOff.slice(0, 16))}`);
        } catch {
          // Expected rejection.
        }
      }

      // 3. STOFF header is allowed by server cadValidation.ts, must also be allowed by client convertCadFile
      const stoffText = 'STOFF\n3 1 0\n0 0 0\n10 0 0\n0 10 0\n3 0 1 2\n';
      try {
        await convertCadFile(
          makeClientFile(stoffText, 'valid_stoff.off', 'text/plain'),
          DEFAULT_TRANSFORM,
          noopProgress,
        );
      } catch (err) {
        failures.push(`convertCadFile rejected server-allowed STOFF header: ${(err as Error).message}`);
      }

      // 4. Reversed DXF ('0\nEOF\n0\nSECTION\n') and prose ('This section reaches eof.')
      for (const badDxf of ['0\nEOF\n0\nSECTION\n', 'This section reaches eof without DXF pairs.']) {
        try {
          await convertCadFile(
            makeClientFile(badDxf, 'bad.dxf', 'application/dxf'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
          failures.push(`convertCadFile accepted invalid DXF: ${JSON.stringify(badDxf)}`);
        } catch {
          // Expected rejection.
        }
      }

      assert.deepEqual(failures, []);
    });

    it('BUG probe: client convertCadFile rejects .gltf external images[].uri, .glb external URIs, and 0-face .ply point clouds', async () => {
      const failures: string[] = [];
      const fetchedUrls: string[] = [];
      const originalFetch = globalThis.fetch;
      const globalRecord = globalThis as unknown as Record<string, unknown>;
      const originalProgressEvent = globalRecord.ProgressEvent;

      if (originalProgressEvent === undefined) {
        globalRecord.ProgressEvent = Event;
      }

      globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith('data:')) {
          fetchedUrls.push(url);
          return Promise.reject(new Error(`Blocked external fetch in test: ${url}`));
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      try {
        // 1. .gltf with embedded data: buffer + external images[].uri
        for (const uri of ['http://example.invalid/tex.png', 'file:///etc/hosts', 'relative_tex.png']) {
          const gltfText = buildEmbeddedTriangleGltfWithExternalImage(uri);
          try {
            await convertCadFile(
              makeClientFile(gltfText, 'external_img.gltf', 'model/gltf+json'),
              DEFAULT_TRANSFORM,
              noopProgress,
            );
            failures.push(`convertCadFile accepted .gltf with external images[].uri=${uri}`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes('external')) {
              failures.push(
                `convertCadFile did not reject external images[].uri=${uri} upfront (got: ${msg})`,
              );
            }
          }
        }

        // 2. .glb with external buffers[].uri in JSON chunk
        const externalGlb = buildGlbWithExternalBufferUri('http://example.invalid/mesh.bin');
        try {
          await convertCadFile(
            makeClientFile(externalGlb, 'external_buf.glb', 'model/gltf-binary'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
          failures.push('convertCadFile accepted .glb with external buffers[].uri');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes('external')) {
            failures.push(
              `convertCadFile did not reject external .glb URI upfront (got: ${msg})`,
            );
          }
        }

        if (fetchedUrls.length > 0) {
          failures.push(`GLTFLoader attempted external fetch(es): ${fetchedUrls.join(', ')}`);
        }

        // 3. .ply point cloud with 6 vertices and 0 faces (must NOT fabricate 2 triangles!)
        const pointCloudPly = [
          'ply',
          'format ascii 1.0',
          'element vertex 6',
          'property float x',
          'property float y',
          'property float z',
          'element face 0',
          'property list uchar int vertex_indices',
          'end_header',
          '0 0 0',
          '10 0 0',
          '0 10 0',
          '0 0 5',
          '10 0 5',
          '0 10 5',
          '',
        ].join('\n');
        try {
          const res = await convertCadFile(
            makeClientFile(pointCloudPly, 'cloud.ply', 'application/octet-stream'),
            DEFAULT_TRANSFORM,
            noopProgress,
          );
          if (res.kind === 'asset') {
            failures.push(
              `convertCadFile fabricated ${res.triangleCount} triangles from a 0-face .ply point cloud`,
            );
          }
        } catch {
          // Expected rejection.
        }
      } finally {
        globalThis.fetch = originalFetch;
        if (originalProgressEvent === undefined) {
          delete globalRecord.ProgressEvent;
        } else {
          globalRecord.ProgressEvent = originalProgressEvent;
        }
      }

      assert.deepEqual(failures, []);
    });

    it('BUG probe: generateCadImportScad validates 32-bit asset IDs, format/extension match, non-zero rounded extrudeHeightMm, and NUL-free comments', () => {
      // Valid baseline: newline and block-comment tokens in originalFilename stay confined to // comment line
      const injectedScad = generateCadImportScad(
        {
          filename: 'cad_1.stl',
          originalFilename: 'evil\nimport("cad_999.stl"); */ cube(1); /*.stl',
          storedFormat: 'stl',
        },
        { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
      );
      assert.deepEqual(scadParser.extractGeometryCadAssets(injectedScad), [
        { cadAssetId: 1, extension: 'stl' },
      ]);

      // Reject negative / 0 / NaN / Infinity extrudeHeightMm
      for (const badHeight of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => {
          generateCadImportScad(
            { filename: 'cad_1.svg', originalFilename: 'a.svg', storedFormat: 'svg' },
            { extrudeHeightMm: badHeight, svgDpi: 96, center2d: true },
          );
        }, Error);
      }

      const failures: string[] = [];

      // 1. Out-of-range > INT32_MAX asset filename ('cad_2147483648.stl')
      try {
        generateCadImportScad(
          { filename: 'cad_2147483648.stl', originalFilename: 'part.stl', storedFormat: 'stl' },
          { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
        );
        failures.push('generateCadImportScad accepted cad_2147483648.stl (> INT32_MAX)');
      } catch {
        // Expected.
      }

      // 2. Mismatched filename extension vs storedFormat ('cad_1.svg' with storedFormat: 'stl')
      try {
        generateCadImportScad(
          { filename: 'cad_1.svg', originalFilename: 'part.svg', storedFormat: 'stl' },
          { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
        );
        failures.push('generateCadImportScad accepted cad_1.svg with storedFormat="stl"');
      } catch {
        // Expected.
      }

      // 3. Tiny positive extrudeHeightMm (1e-5) rounding down to `extrude_height = 0;`
      try {
        const tinyCode = generateCadImportScad(
          { filename: 'cad_1.svg', originalFilename: 'part.svg', storedFormat: 'svg' },
          { extrudeHeightMm: 0.00001, svgDpi: 96, center2d: true },
        );
        if (tinyCode.includes('extrude_height = 0;')) {
          failures.push('generateCadImportScad rounded extrudeHeightMm=0.00001 to extrude_height = 0;');
        }
      } catch {
        // Rejecting sub-micron extrudeHeightMm is also valid.
      }

      // 4. NUL byte in originalFilename must be stripped or rejected so VersionModel never 400s
      try {
        const nulCode = generateCadImportScad(
          { filename: 'cad_1.stl', originalFilename: 'bad\u0000name.stl', storedFormat: 'stl' },
          { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
        );
        if (nulCode.includes('\u0000')) {
          failures.push('generateCadImportScad emitted NUL character into SCAD comment');
        }
      } catch {
        // Throwing is also valid.
      }

      assert.deepEqual(failures, []);
    });
  });

  describe('3. Path traversal, IDOR, deferred FKs, concurrent/historical remix & AI context', () => {
    it('enforces anti-oracle 404s, deferred FK standalone-delete protection (23503), concurrent & historical remixes, and AI cadAssetIds validation', async () => {
      const recorded: RecordedAiRequest[] = [];
      let aiReply = '';
      const aiApp = createTestAppWithAi(
        pool,
        stubChatReply(() => aiReply, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(aiApp, 'alice');
      const bob = await signUp(aiApp, 'bob');
      const carol = await signUp(aiApp, 'carol');

      await alice
        .put('/api/settings/ai')
        .send({ baseUrl: BASE_URL, model: MODEL, apiKey: API_KEY })
        .expect(200);

      const aliceProject = await createProject(alice, 'Alice Deep CAD');
      const bobPrivateProject = await createProject(bob, 'Bob Secret CAD');

      const stlBytes = buildSingleTriangleStl([0, 0, 0], [20, 0, 0], [0, 30, 0]);
      const svgBytes = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="10" height="10"/></svg>',
        'utf8',
      );

      const aliceStlV2 = cadAssetOf(
        await uploadCad(alice, aliceProject.projectId, stlBytes, 'v2_base.stl', 'stl', 'stl'),
      );
      const aliceSvgV3 = cadAssetOf(
        await uploadCad(alice, aliceProject.projectId, svgBytes, 'v3_logo.svg', 'svg', 'svg'),
      );
      const bobPrivateStl = cadAssetOf(
        await uploadCad(bob, bobPrivateProject.projectId, stlBytes, 'secret.stl', 'stl', 'stl'),
      );

      const imgRes = await alice
        .post(`/api/projects/${aliceProject.projectId}/images`)
        .attach('file', buildMinimalPng(16, 16), { filename: 'tex.png', contentType: 'image/png' });
      assert.equal(imgRes.status, 201);
      const aliceImgId = (imgRes.body.image as { imageId: number }).imageId;

      // Uniform 404 anti-oracle across private, missing, 0, negative, >INT32_MAX, and non-numeric IDs
      const probeUrls = [
        `/api/cad-assets/${bobPrivateStl.cadAssetId}`,
        '/api/cad-assets/999999',
        '/api/cad-assets/0',
        '/api/cad-assets/-1',
        '/api/cad-assets/2147483648',
        '/api/cad-assets/cad_1',
      ];
      for (const url of probeUrls) {
        const r1 = await alice.get(url);
        const r2 = await request(aiApp).get(url);
        assertErrorJson(r1, 404);
        assertErrorJson(r2, 404);
        assert.deepEqual(r1.body, { error: 'CAD asset not found' });
        assert.deepEqual(r2.body, { error: 'CAD asset not found' });
      }

      // Route ID boundaries on /api/projects/:projectId/cad-assets
      for (const badId of ['0', '-5', '01', '2147483648', 'abc']) {
        assertErrorJson(await alice.get(`/api/projects/${badId}/cad-assets`), 404);
        assertErrorJson(
          await uploadCad(alice, Number.NaN, stlBytes, 'x.stl', 'stl', 'stl').catch(() =>
            alice.post(`/api/projects/${badId}/cad-assets`),
          ),
          404,
        );
      }

      // Version 2 uses aliceStlV2 + aliceImgId; Version 3 (latest) replaces it with aliceSvgV3 only!
      const v2 = versionOf(
        await alice.post(`/api/projects/${aliceProject.projectId}/versions`).send({
          scadCode: `import("cad_${aliceStlV2.cadAssetId}.stl");\nsurface(file = "img_${aliceImgId}.png");`,
          source: 'cad_import',
          prompt: 'v2 stl + img',
        }),
      );
      const v3 = versionOf(
        await alice.post(`/api/projects/${aliceProject.projectId}/versions`).send({
          scadCode: `linear_extrude(height = 3) import("cad_${aliceSvgV3.cadAssetId}.svg", dpi = 96);`,
          source: 'cad_import',
          prompt: 'v3 svg only',
        }),
      );
      assert.equal(v3.versionNumber, 3);

      // Standalone DELETE FROM cad_assets on a version-referenced CAD asset MUST still fail with 23503 at commit!
      await assert.rejects(
        async () => {
          await pool.query('DELETE FROM cad_assets WHERE cad_asset_id = $1', [
            aliceStlV2.cadAssetId,
          ]);
        },
        (err: unknown) => {
          assert.equal((err as DatabaseError).code, '23503');
          return true;
        },
      );

      // Publish Alice's project, then run concurrent remixes of historical v2 (whose STL is NOT in latest v3!)
      await alice
        .patch(`/api/projects/${aliceProject.projectId}`)
        .send({ visibility: 'public' })
        .expect(200);

      // Cross-project remix IDOR: passing Bob's private versionId to Alice's public remix route -> 404
      assertErrorJson(
        await carol
          .post(`/api/projects/${aliceProject.projectId}/remix`)
          .send({ versionId: bobPrivateProject.latestVersion.versionId }),
        404,
      );

      const [remixA, remixB] = await Promise.all([
        bob.post(`/api/projects/${aliceProject.projectId}/remix`).send({ versionId: v2.versionId }),
        carol
          .post(`/api/projects/${aliceProject.projectId}/remix`)
          .send({ versionId: v2.versionId }),
      ]);
      assert.equal(remixA.status, 201);
      assert.equal(remixB.status, 201);

      for (const [agent, remixRes] of [
        [bob, remixA],
        [carol, remixB],
      ] as [request.Agent, request.Response][]) {
        const remixed = projectOf(remixRes);
        assert.equal(remixed.latestVersion.cadAssets.length, 1);
        assert.equal(remixed.latestVersion.cadAssets[0].storedFormat, 'stl');
        assert.notEqual(remixed.latestVersion.cadAssets[0].cadAssetId, aliceStlV2.cadAssetId);
        // Only v2's STL asset should have been copied into the remix project (not v3's unreferenced SVG)
        const copiedAssets = cadAssetsOf(
          await agent.get(`/api/projects/${remixed.projectId}/cad-assets`),
        );
        assert.equal(copiedAssets.length, 1);
        assert.equal(copiedAssets[0].storedFormat, 'stl');
      }

      // AI cadAssetIds edge cases: non-array, duplicates, 0, negative, float, >INT32_MAX, string, >6 IDs
      const invalidCadIdPayloads: unknown[] = [
        'not-an-array',
        null,
        { 0: aliceStlV2.cadAssetId },
        [aliceStlV2.cadAssetId, aliceStlV2.cadAssetId],
        [0],
        [-1],
        [1.5],
        [2147483648],
        [String(aliceStlV2.cadAssetId)],
        [1, 2, 3, 4, 5, 6, 7],
        [bobPrivateStl.cadAssetId],
      ];
      for (const badIds of invalidCadIdPayloads) {
        assertErrorJson(
          await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
            prompt: 'Validate cadAssetIds',
            cadAssetIds: badIds,
          }),
          400,
        );
      }

      // AI hallucinating wrong extension on an existing owned CAD asset (cad_<stlId>.svg) -> 502 + ai_requests error log
      aiReply = `\`\`\`openscad\nlinear_extrude(height = 4) import("cad_${aliceStlV2.cadAssetId}.svg");\n\`\`\``;
      const wrongExtRes = await alice.post(`/api/projects/${aliceProject.projectId}/ai`).send({
        prompt: 'Hallucinate wrong extension',
        cadAssetIds: [aliceStlV2.cadAssetId],
      });
      assertErrorJson(wrongExtRes, 502);

      const errorLogs = await pool.query<AiRequestRow>(
        `SELECT status, version_id, error_message
         FROM ai_requests
         WHERE project_id = $1 AND status = 'error'`,
        [aliceProject.projectId],
      );
      assert.equal(errorLogs.rows.length, 1);
      assert.equal(errorLogs.rows[0].version_id, null);
      assert.ok(
        (errorLogs.rows[0].error_message as string).includes(`cad_${aliceStlV2.cadAssetId}.svg`),
      );

      // Deleting Alice's multi-version CAD project cascades cleanly while remixes survive
      const delRes = await alice.delete(`/api/projects/${aliceProject.projectId}`);
      assert.equal(delRes.status, 200);
      assert.deepEqual(delRes.body, { ok: true });
    });

    it('BUG probe: ScadParser and scadCadRefs ignore backslash paths, trailing-slash directory paths, and bare non-string OpenSCAD identifiers', () => {
      // Escaped quotes inside an earlier string literal must not break extraction of a real import("cad_1.stl")
      const validWithEscapedQuotes = 'echo("quote \\" inside"); import("cad_1.stl");';
      assert.deepEqual(scadParser.extractGeometryCadAssets(validWithEscapedQuotes), [
        { cadAssetId: 1, extension: 'stl' },
      ]);
      assert.deepEqual(extractCadAssetReferences(validWithEscapedQuotes), [
        { cadAssetId: 1, filename: 'cad_1.stl' },
      ]);

      // None of the following are valid root virtual-FS `"cad_<id>.<ext>"` file references:
      const spoofedScad = [
        'import("..\\\\cad_1.stl");',
        'import("subdir\\\\cad_2.svg");',
        'import("cad_3.stl/nested.stl");',
        'cad_4 = [1, 2]; x = cad_4.stl;',
        'import("cad_01.stl");',
      ].join('\n');

      assert.deepEqual(scadParser.extractGeometryCadAssets(spoofedScad), []);
      assert.deepEqual(extractCadAssetReferences(spoofedScad), []);
      assert.equal(
        scadParser.rewriteCadAssetIds(
          spoofedScad,
          new Map<number, number>([
            [1, 10],
            [2, 20],
            [3, 30],
            [4, 40],
          ]),
        ),
        spoofedScad,
      );
    });

    it('BUG probe: POST /api/projects/:id/ai exposes active latestVersion CAD geometry metadata even when cadAssetIds is empty (Fix-with-AI & follow-up edits)', async () => {
      const recorded: RecordedAiRequest[] = [];
      let aiReply = '';
      const aiApp = createTestAppWithAi(
        pool,
        stubChatReply(() => aiReply, recorded),
        TEST_AI_TIMEOUT_MS,
      );

      const alice = await signUp(aiApp, 'alice');
      await alice
        .put('/api/settings/ai')
        .send({ baseUrl: BASE_URL, model: MODEL, apiKey: API_KEY })
        .expect(200);

      const project = await createProject(alice, 'Active CAD AI Context');
      const stlBytes = buildSingleTriangleStl([0, 0, 0], [25, 0, 0], [0, 40, 15]);
      const uploaded = cadAssetOf(
        await uploadCad(alice, project.projectId, stlBytes, 'bracket.step', 'stl', 'step'),
      );

      // Simulate CadPanel "Import into Model": latestVersion now imports cad_<id>.stl
      await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({
          scadCode: `import("cad_${uploaded.cadAssetId}.stl");`,
          source: 'cad_import',
          prompt: 'Imported bracket.step',
        })
        .expect(201);

      // Simulate ProjectPage "Fix with AI" or follow-up prompt where cadAssetIds is []
      aiReply = `\`\`\`openscad\ndifference() {\n  import("cad_${uploaded.cadAssetId}.stl");\n  cylinder(h = 20, r = 3, $fn = 24);\n}\n\`\`\``;
      const aiRes = await alice.post(`/api/projects/${project.projectId}/ai`).send({
        prompt: 'Drill a 6mm hole near the origin',
        referenceImageIds: [],
        geometryImageIds: [],
        cadAssetIds: [],
      });
      assert.equal(aiRes.status, 201);

      assert.equal(recorded.length, 1);
      const userMessage = recorded[0].payload.messages[1].content as string;
      assert.equal(
        userMessage.includes('Available CAD geometry files: none'),
        false,
        'AI prompt must not claim "Available CAD geometry files: none" when current OpenSCAD code already imports cad_<id>.stl',
      );
      assert.ok(
        userMessage.includes(uploaded.filename) && userMessage.includes('25x40x15 mm'),
        `AI prompt must include active version CAD filename and mm dimensions, got:\n${userMessage}`,
      );
    });
  });
});
