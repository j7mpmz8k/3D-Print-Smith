import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import * as THREE from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { parseAndCenterStl } from '../../client/src/lib/laserUtils';
import {
  convertGeometryToGlb,
  convertGeometryToObj,
  exportModelFile,
} from '../../client/src/lib/meshExporter';
import {
  analyzePrintability,
  buildOverhangHighlightGeometry,
} from '../../client/src/lib/printabilityCheck';
import {
  extractScadParameters,
  updateScadParameter,
} from '../../client/src/lib/scadParams';
import { STARTER_TEMPLATES } from '../../client/src/lib/starterTemplates';
import {
  createTestApp,
  resetDatabase,
  setupTestDatabase,
} from './testDatabase';

const VALID_PASSWORD = 'm9-challenge-pass';
const MAX_STARTER_SCAD_BYTES = 102400;
const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
  scadCode: string;
  images: { imageId: number; role: string }[];
  cadAssets: { cadAssetId: number; filename: string; storedFormat: string }[];
}

interface ProjectDetail {
  projectId: number;
  title: string;
  visibility: string;
  isOwner: boolean;
  latestVersion: VersionDetail;
}

interface CapturedDownload {
  fileName: string;
  blob: Blob;
  url: string;
  clicked: boolean;
  revoked: boolean;
}

interface GlbJsonRoot {
  asset: { version: string };
  meshes: { primitives: { attributes: Record<string, number> }[] }[];
  accessors: {
    count: number;
    type: string;
    min: unknown[];
    max: unknown[];
  }[];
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

function assertNear(actual: number, expected: number, tolerance: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance} of ${expected}`,
  );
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

async function countTableRows(pool: Pool, tableName: 'projects' | 'versions'): Promise<number> {
  const queryText =
    tableName === 'projects'
      ? 'SELECT COUNT(*) AS count FROM projects'
      : 'SELECT COUNT(*) AS count FROM versions';
  const result = await pool.query<{ count: string }>(queryText);
  return Number(result.rows[0].count);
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
  ihdr[9] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IEND', Buffer.alloc(0))]);
}

function buildOneTriangleBinaryStl(): Buffer {
  const buf = Buffer.alloc(84 + 50, 0);
  buf.write('PrintSmith test STL', 0, 'ascii');
  buf.writeUInt32LE(1, 80);
  const off = 84;
  buf.writeFloatLE(0, off);
  buf.writeFloatLE(0, off + 4);
  buf.writeFloatLE(1, off + 8);
  buf.writeFloatLE(0, off + 12);
  buf.writeFloatLE(0, off + 16);
  buf.writeFloatLE(0, off + 20);
  buf.writeFloatLE(10, off + 24);
  buf.writeFloatLE(0, off + 28);
  buf.writeFloatLE(0, off + 32);
  buf.writeFloatLE(0, off + 36);
  buf.writeFloatLE(10, off + 40);
  buf.writeFloatLE(0, off + 44);
  buf.writeUInt16LE(0, off + 48);
  return buf;
}

async function compileScadToBinaryStl(scadCode: string): Promise<ArrayBuffer> {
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
  return new Uint8Array(stlBytes).buffer;
}

function buildSlopedDownwardTriangle(angleFromVerticalDeg: number, zBase: number): number[] {
  // For overhang angle `theta` from vertical (0 = vertical wall, 90 = horizontal ceiling),
  // u = (0, 10, 0) and v = (10 * sin(theta), 0, 10 * cos(theta)) give
  // u x v = (100 * cos(theta), 0, -100 * sin(theta)), so unitNz = -sin(theta).
  const rad = (angleFromVerticalDeg * Math.PI) / 180;
  const dx = Math.sin(rad) * 10;
  const dz = Math.cos(rad) * 10;
  return [
    0, 0, zBase,
    0, 10, zBase,
    dx, 0, zBase + dz,
  ];
}

function invertGeometryWinding(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const nonIndexed = source.index !== null ? source.toNonIndexed() : source.clone();
  const posAttr = nonIndexed.getAttribute('position');
  const flipped = new Float32Array(posAttr.count * 3);
  let base = 0;
  while (base + 2 < posAttr.count) {
    const outOff = base * 3;
    flipped[outOff] = posAttr.getX(base);
    flipped[outOff + 1] = posAttr.getY(base);
    flipped[outOff + 2] = posAttr.getZ(base);

    flipped[outOff + 3] = posAttr.getX(base + 2);
    flipped[outOff + 4] = posAttr.getY(base + 2);
    flipped[outOff + 5] = posAttr.getZ(base + 2);

    flipped[outOff + 6] = posAttr.getX(base + 1);
    flipped[outOff + 7] = posAttr.getY(base + 1);
    flipped[outOff + 8] = posAttr.getZ(base + 1);
    base += 3;
  }
  const inverted = new THREE.BufferGeometry();
  inverted.setAttribute('position', new THREE.BufferAttribute(flipped, 3));
  inverted.computeVertexNormals();
  return inverted;
}

// Scoped browser FileReader + Blob download DOM shim for testing GLTFExporter
// and exportModelFile cleanly inside Node without polluting globalThis.
class ScopedFileReader {
  result: ArrayBuffer | string | null = null;
  onloadend: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;

  readAsArrayBuffer(blob: Blob): void {
    blob
      .arrayBuffer()
      .then((buffer) => {
        this.result = buffer;
        if (this.onloadend !== null) {
          this.onloadend();
        }
      })
      .catch((caught: unknown) => {
        if (this.onerror !== null) {
          this.onerror(caught);
        }
      });
  }

  readAsDataURL(blob: Blob): void {
    blob
      .arrayBuffer()
      .then((buffer) => {
        const mime = blob.type.length > 0 ? blob.type : 'application/octet-stream';
        this.result = `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
        if (this.onloadend !== null) {
          this.onloadend();
        }
      })
      .catch((caught: unknown) => {
        if (this.onerror !== null) {
          this.onerror(caught);
        }
      });
  }
}

async function withBrowserExportShims<T>(
  fn: (downloads: CapturedDownload[], flushTimers: () => void) => Promise<T>,
): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const hadFileReader = 'FileReader' in globals;
  const prevFileReader = globals.FileReader;
  const hadDocument = 'document' in globals;
  const prevDocument = globals.document;
  const hadWindow = 'window' in globals;
  const prevWindow = globals.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  const downloads: CapturedDownload[] = [];
  const blobByUrl = new Map<string, Blob>();
  const pendingTimers: (() => void)[] = [];
  let activeLink: { href: string; download: string; style: { display: string }; click: () => void } | null = null;
  let appendedCount = 0;
  let nextUrlSeq = 0;

  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    nextUrlSeq += 1;
    const fakeUrl = `blob:printsmith-test/${nextUrlSeq}`;
    if (obj instanceof Blob) {
      blobByUrl.set(fakeUrl, obj);
    }
    return fakeUrl;
  };

  URL.revokeObjectURL = (url: string): void => {
    for (const entry of downloads) {
      if (entry.url === url) {
        entry.revoked = true;
      }
    }
  };

  globals.FileReader = ScopedFileReader;
  globals.window = {
    setTimeout(callback: () => void): number {
      pendingTimers.push(callback);
      return pendingTimers.length;
    },
  };
  globals.document = {
    createElement(tag: string): unknown {
      if (tag !== 'a') {
        throw new Error(`Unexpected createElement(${tag})`);
      }
      const link = {
        href: '',
        download: '',
        style: { display: '' },
        click(): void {
          const blob = blobByUrl.get(link.href);
          if (blob === undefined) {
            throw new Error(`Missing blob for URL ${link.href}`);
          }
          downloads.push({
            fileName: link.download,
            blob,
            url: link.href,
            clicked: true,
            revoked: false,
          });
        },
      };
      activeLink = link;
      return link;
    },
    body: {
      appendChild(node: unknown): void {
        assert.equal(node, activeLink);
        appendedCount += 1;
      },
      removeChild(node: unknown): void {
        assert.equal(node, activeLink);
        appendedCount -= 1;
        assert.equal(appendedCount, 0, 'temporary download anchor must be removed cleanly');
      },
    },
  };

  function flushTimers(): void {
    while (pendingTimers.length > 0) {
      const next = pendingTimers.shift();
      if (next !== undefined) {
        next();
      }
    }
  }

  try {
    return await fn(downloads, flushTimers);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    if (hadFileReader) {
      globals.FileReader = prevFileReader;
    } else {
      delete globals.FileReader;
    }
    if (hadDocument) {
      globals.document = prevDocument;
    } else {
      delete globals.document;
    }
    if (hadWindow) {
      globals.window = prevWindow;
    } else {
      delete globals.window;
    }
  }
}

function parseGlbContainer(glb: ArrayBuffer): { json: GlbJsonRoot; binByteLength: number } {
  assert.ok(glb.byteLength >= 28, `GLB too short: ${glb.byteLength}`);
  const view = new DataView(glb);
  assert.equal(view.getUint32(0, true), GLB_MAGIC, 'GLB magic must equal 0x46546C67');
  assert.equal(view.getUint32(4, true), GLB_VERSION, 'GLB version must equal 2');
  assert.equal(view.getUint32(8, true), glb.byteLength, 'GLB header length must match byteLength');

  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  assert.equal(jsonChunkType, GLB_CHUNK_JSON, 'first GLB chunk must be JSON (0x4E4F534A)');
  assert.ok(20 + jsonChunkLen <= glb.byteLength, 'JSON chunk length must fit inside GLB');

  const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
    new Uint8Array(glb, 20, jsonChunkLen),
  );
  const json = JSON.parse(jsonText) as GlbJsonRoot;

  const binHeaderOffset = 20 + jsonChunkLen;
  assert.ok(binHeaderOffset + 8 <= glb.byteLength, 'GLB must include BIN chunk header');
  const binChunkLen = view.getUint32(binHeaderOffset, true);
  const binChunkType = view.getUint32(binHeaderOffset + 4, true);
  assert.equal(binChunkType, GLB_CHUNK_BIN, 'second GLB chunk must be BIN (0x004E4942)');
  assert.equal(binHeaderOffset + 8 + binChunkLen, glb.byteLength, 'GLB chunks must pack to exact length');

  return { json, binByteLength: binChunkLen };
}

describe('Milestone 9 adversarial security & correctness challenge', () => {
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

  describe('1. POST /api/projects optional scadCode security, UTF-8 bounds & atomic rollback', () => {
    it('supports omitted scadCode, exact 102,400-byte UTF-8 scadCode, and rejects invalid/oversized/foreign-asset payloads with 0 orphan rows', async () => {
      assertErrorJson(
        await request(app).post('/api/projects').send({ title: 'Anon', scadCode: 'cube(10);' }),
        401,
      );

      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');

      // 1. Omitting scadCode still creates default starter cube (blank version 1)
      const defaultRes = await alice.post('/api/projects').send({ title: '  Default Cube  ' });
      assert.equal(defaultRes.status, 201);
      const defaultProj = projectOf(defaultRes);
      assert.equal(defaultProj.title, 'Default Cube');
      assert.equal(defaultProj.latestVersion.versionNumber, 1);
      assert.equal(defaultProj.latestVersion.source, 'blank');
      assert.ok(defaultProj.latestVersion.scadCode.includes('cube(10);'));

      // 2. Valid custom scadCode and exact 102,400 UTF-8 byte boundary succeed with 201
      const standTemplate = STARTER_TEMPLATES[0];
      assert.ok(standTemplate.scadCode !== null);
      const customRes = await alice
        .post('/api/projects')
        .send({ title: standTemplate.title, scadCode: standTemplate.scadCode });
      assert.equal(customRes.status, 201);
      assert.equal(projectOf(customRes).latestVersion.scadCode, standTemplate.scadCode);
      assert.equal(projectOf(customRes).latestVersion.source, 'blank');

      const scadSuffix = '\ncube([12, 14, 16]);';
      const multiByteCommentPrefix = '// ';
      // Each 'é' is 2 UTF-8 bytes; pad to exact 102,400 UTF-8 bytes
      const remainingBytes =
        MAX_STARTER_SCAD_BYTES
        - Buffer.byteLength(multiByteCommentPrefix, 'utf8')
        - Buffer.byteLength(scadSuffix, 'utf8');
      const eCount = Math.floor(remainingBytes / 2);
      const asciiPad = remainingBytes - eCount * 2;
      const exactBoundaryScad =
        multiByteCommentPrefix + 'é'.repeat(eCount) + 'x'.repeat(asciiPad) + scadSuffix;
      assert.equal(Buffer.byteLength(exactBoundaryScad, 'utf8'), MAX_STARTER_SCAD_BYTES);

      const exactRes = await alice
        .post('/api/projects')
        .send({ title: 'Exact 100KB UTF-8', scadCode: exactBoundaryScad });
      assert.equal(exactRes.status, 201);
      assert.equal(projectOf(exactRes).latestVersion.scadCode, exactBoundaryScad);

      // Seed Bob's public project with a real image and a real CAD asset to test cross-project smuggling
      const bobProjRes = await bob.post('/api/projects').send({ title: 'Bob Public Assets' });
      assert.equal(bobProjRes.status, 201);
      const bobProjectId = projectOf(bobProjRes).projectId;
      await bob.patch(`/api/projects/${bobProjectId}`).send({ visibility: 'public' });

      const bobImgRes = await bob
        .post(`/api/projects/${bobProjectId}/images`)
        .attach('file', buildMinimalPng(16, 16), { filename: 'bob.png', contentType: 'image/png' });
      assert.equal(bobImgRes.status, 201);
      const bobImageId = Number((bobImgRes.body.image as { imageId: number }).imageId);

      const bobCadRes = await bob
        .post(`/api/projects/${bobProjectId}/cad-assets`)
        .field('storedFormat', 'stl')
        .field('sourceFormat', 'stl')
        .attach('file', buildOneTriangleBinaryStl(), {
          filename: 'bob.stl',
          contentType: 'application/octet-stream',
        });
      assert.equal(bobCadRes.status, 201);
      const bobCadId = Number((bobCadRes.body.cadAsset as { cadAssetId: number }).cadAssetId);

      const projectsBefore = await countTableRows(pool, 'projects');
      const versionsBefore = await countTableRows(pool, 'versions');

      // Multi-byte string whose UTF-16 .length <= 102,400 (51,215) while UTF-8 byteLength > 102,400!
      const unicodeOversized = `// ${'🔥'.repeat(25600)}\ncube(10);`;
      assert.ok(unicodeOversized.length <= MAX_STARTER_SCAD_BYTES);
      assert.ok(Buffer.byteLength(unicodeOversized, 'utf8') > MAX_STARTER_SCAD_BYTES);

      const asciiOversized = `// ${'a'.repeat(MAX_STARTER_SCAD_BYTES - 2)}`;
      assert.equal(Buffer.byteLength(asciiOversized, 'utf8'), MAX_STARTER_SCAD_BYTES + 1);

      const rejectedPayloads: Record<string, unknown>[] = [
        { title: 'Null Scad', scadCode: null },
        { title: 'Numeric Scad', scadCode: 123 },
        { title: 'Boolean Scad', scadCode: true },
        { title: 'Object Scad', scadCode: { code: 'cube(10);' } },
        { title: 'Array Scad', scadCode: ['cube(10);'] },
        { title: 'Empty Scad', scadCode: '' },
        { title: 'Whitespace Scad', scadCode: '   \n\t\r  ' },
        { title: 'NUL Scad', scadCode: 'cube(10);\u0000' },
        { title: 'ASCII >100KB', scadCode: asciiOversized },
        { title: 'Unicode >100KB', scadCode: unicodeOversized },
        { title: 'Missing Image Ref', scadCode: 'surface(file = "img_1.png", invert = true);' },
        { title: 'Missing CAD STL Ref', scadCode: 'import("cad_1.stl");' },
        { title: 'Missing CAD SVG Ref', scadCode: 'linear_extrude(5) import("cad_1.svg");' },
        { title: 'Foreign Public Image Ref', scadCode: `surface(file = "img_${bobImageId}.png");` },
        { title: 'Foreign Public CAD Ref', scadCode: `import("cad_${bobCadId}.stl");` },
      ];

      for (const payload of rejectedPayloads) {
        const badRes = await alice.post('/api/projects').send(payload);
        assertErrorJson(badRes, 400);
      }

      // Atomic rollback guarantee: ZERO orphaned projects or versions created by any rejected request
      assert.equal(await countTableRows(pool, 'projects'), projectsBefore);
      assert.equal(await countTableRows(pool, 'versions'), versionsBefore);
    });

    it('BUG probe: POST /api/projects rejects lone UTF-16 surrogates in scadCode with 400 instead of storing U+FFFD mojibake', async () => {
      const alice = await signUp(app, 'alice');
      const projectsBefore = await countTableRows(pool, 'projects');

      const loneHigh = '// lone high surrogate \ud800\ncube(10);';
      const loneLow = '// lone low surrogate \udfff\ncube(10);';

      for (const malformedScad of [loneHigh, loneLow]) {
        const res = await alice
          .post('/api/projects')
          .send({ title: 'Surrogate Check', scadCode: malformedScad });
        assertErrorJson(res, 400);
      }

      assert.equal(await countTableRows(pool, 'projects'), projectsBefore);
    });
  });

  describe('2. starterTemplates.ts OpenSCAD Manifold WASM & Customize slider verification', () => {
    it('compiles all 3 parametric templates across default, min, max, and corner slider bounds with minZ === 0 and 0 floating islands', async () => {
      assert.equal(STARTER_TEMPLATES.length, 4);
      const ids = STARTER_TEMPLATES.map((item) => item.id);
      assert.deepEqual(ids, ['phone-stand', 'snap-box', 'keychain', 'import-cad']);

      const importTemplate = STARTER_TEMPLATES[3];
      assert.equal(importTemplate.openTab, 'cad');
      assert.equal(importTemplate.scadCode, null);

      for (const template of STARTER_TEMPLATES) {
        if (template.scadCode === null) {
          continue;
        }
        assert.equal(template.openTab, 'images');

        const params = extractScadParameters(template.scadCode);
        assert.equal(
          params.length,
          4,
          `template ${template.id} must expose exactly 4 Customize sliders`,
        );

        let allMinCode = template.scadCode;
        let allMaxCode = template.scadCode;
        for (const param of params) {
          assert.ok(param.min < param.max, `${template.id}.${param.name} must have min < max`);
          assert.ok(
            param.value >= param.min && param.value <= param.max,
            `${template.id}.${param.name} default must lie within [min, max]`,
          );
          assert.ok(param.step > 0, `${template.id}.${param.name} must have positive step`);
          allMinCode = updateScadParameter(allMinCode, param.name, param.min);
          allMaxCode = updateScadParameter(allMaxCode, param.name, param.max);
        }

        for (const variantCode of [template.scadCode, allMinCode, allMaxCode]) {
          const stlBuffer = await compileScadToBinaryStl(variantCode);
          assert.ok(stlBuffer.byteLength > 84);
          const view = new DataView(stlBuffer);
          const triCount = view.getUint32(80, true);
          assert.ok(triCount >= 12);
          assert.equal(84 + triCount * 50, stlBuffer.byteLength);

          const parsed = parseAndCenterStl(stlBuffer);
          assert.ok(parsed.dimensions.x > 0, `${template.id} sizeX must be positive`);
          assert.ok(parsed.dimensions.y > 0, `${template.id} sizeY must be positive`);
          assert.ok(parsed.dimensions.z > 0, `${template.id} sizeZ must be positive`);
          assertNear(parsed.rawMinZ, 0, 1e-4, `${template.id} rawMinZ must rest on Z = 0`);

          const printability = analyzePrintability(parsed.geometry);
          assert.equal(printability.totalTriangleCount, triCount);
          assert.equal(
            printability.floatingIslandCount,
            0,
            `${template.id} must have zero floating islands`,
          );
          parsed.geometry.dispose();
        }
      }
    });
  });

  describe('3. printabilityCheck.ts geometry, overhangs, floating islands & edge-case fuzzing', () => {
    it('classifies grounded cubes, sloped overhangs, Z=10 shelves vs Z=0 bases, floating islands, indexed meshes, and NaN/degenerate inputs', () => {
      // 1. Grounded cube (minZ = 0): 0 overhangs, 0 floating islands
      const groundedCube = new THREE.BoxGeometry(20, 20, 15);
      groundedCube.translate(0, 0, 7.5);
      const cubeCheck = analyzePrintability(groundedCube);
      assert.equal(cubeCheck.totalTriangleCount, 12);
      assert.equal(cubeCheck.overhangTriangleCount, 0);
      assert.equal(cubeCheck.overhangPercent, 0);
      assert.equal(cubeCheck.floatingIslandCount, 0);
      assert.deepEqual(cubeCheck.overhangTriangleIndices, []);

      // 2. Sloped faces: exact integer 45 deg (nz = -SQRT1_2) & 30 deg NOT flagged; 46 deg, 60 deg, and Z=10 shelf (nz = -1) FLAGGED; Z=0 bottom NOT flagged
      const positions = new Float32Array([
        // Tri 0: flat bottom on build plate Z = 0 (nz = -1, maxZ = 0 <= 0.2) -> NOT overhang
        0, 0, 0,  0, 10, 0,  10, 0, 0,
        // Tri 1: exact integer 45 deg at Z = [2..5] (u=(0,10,0), v=(3,0,3) -> nz = -SQRT1_2) -> NOT overhang
        0, 0, 2,  0, 10, 2,  3, 0, 5,
        // Tri 2: 46 deg downward slope at Z >= 2 -> OVERHANG
        ...buildSlopedDownwardTriangle(46, 2),
        // Tri 3: 60 deg downward slope at Z >= 2 -> OVERHANG
        ...buildSlopedDownwardTriangle(60, 2),
        // Tri 4: horizontal downward overhang shelf at Z = 10 (nz = -1, maxZ = 10) -> OVERHANG
        20, 0, 10,  20, 10, 10,  30, 0, 10,
      ]);
      const mixedGeom = new THREE.BufferGeometry();
      mixedGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      const mixedCheck = analyzePrintability(mixedGeom);
      assert.equal(mixedCheck.totalTriangleCount, 5);
      assert.equal(mixedCheck.overhangTriangleCount, 3);
      assert.deepEqual(mixedCheck.overhangTriangleIndices, [2, 3, 4]);
      assert.equal(mixedCheck.overhangPercent, 60);

      const highlight = buildOverhangHighlightGeometry(mixedGeom, mixedCheck);
      const hiPos = highlight.getAttribute('position');
      const hiNorm = highlight.getAttribute('normal');
      assert.equal(hiPos.count, 9);
      assert.equal(hiNorm.count, 9);
      let vIdx = 0;
      while (vIdx < hiNorm.count) {
        assert.ok(Number.isFinite(hiNorm.getX(vIdx)));
        assert.ok(Number.isFinite(hiNorm.getY(vIdx)));
        assert.ok(Number.isFinite(hiNorm.getZ(vIdx)));
        vIdx += 1;
      }
      highlight.dispose();

      // 3. Disconnected islands: second island at Z = 0 -> 0 floating; second island at Z = 5 -> 1 floating
      const groundedTwoIslands = new THREE.BufferGeometry();
      const boxA = new THREE.BoxGeometry(10, 10, 10).toNonIndexed();
      boxA.translate(0, 0, 5);
      const boxBGrounded = new THREE.BoxGeometry(8, 8, 8).toNonIndexed();
      boxBGrounded.translate(25, 0, 4);
      const boxBFloating = new THREE.BoxGeometry(8, 8, 8).toNonIndexed();
      boxBFloating.translate(25, 0, 9); // minZ = 5

      const posA = boxA.getAttribute('position').array as Float32Array;
      const posBGrounded = boxBGrounded.getAttribute('position').array as Float32Array;
      const posBFloating = boxBFloating.getAttribute('position').array as Float32Array;

      const twoGroundedArr = new Float32Array(posA.length + posBGrounded.length);
      twoGroundedArr.set(posA, 0);
      twoGroundedArr.set(posBGrounded, posA.length);
      groundedTwoIslands.setAttribute('position', new THREE.BufferAttribute(twoGroundedArr, 3));
      assert.equal(analyzePrintability(groundedTwoIslands).floatingIslandCount, 0);

      const twoWithFloater = new THREE.BufferGeometry();
      const twoFloatingArr = new Float32Array(posA.length + posBFloating.length);
      twoFloatingArr.set(posA, 0);
      twoFloatingArr.set(posBFloating, posA.length);
      twoWithFloater.setAttribute('position', new THREE.BufferAttribute(twoFloatingArr, 3));
      const floaterCheck = analyzePrintability(twoWithFloater);
      assert.equal(floaterCheck.floatingIslandCount, 1);
      assert.equal(floaterCheck.overhangTriangleCount, 2); // bottom of floating cube at Z = 5

      // 4. Indexed vs non-indexed equivalence
      const indexedBox = new THREE.BoxGeometry(10, 10, 10);
      indexedBox.translate(0, 0, 9); // floating at Z = 4..14
      const nonIndexedBox = indexedBox.toNonIndexed();
      assert.deepEqual(analyzePrintability(indexedBox), analyzePrintability(nonIndexedBox));

      // 5. Empty, NaN, Infinity, zero-area degenerate, and out-of-range index fuzzing
      assert.deepEqual(analyzePrintability(new THREE.BufferGeometry()), {
        overhangTriangleCount: 0,
        totalTriangleCount: 0,
        overhangPercent: 0,
        floatingIslandCount: 0,
        overhangTriangleIndices: [],
        openEdgeCount: 0,
        isWatertight: false,
      });

      const fuzzyGeom = new THREE.BufferGeometry();
      fuzzyGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(
          new Float32Array([
            NaN, 0, 5,  1, 0, 5,  0, 1, 5,
            Infinity, 0, 5,  1, 0, 5,  0, 1, 5,
            2, 2, 5,  4, 4, 5,  6, 6, 5, // collinear zero-area
            0, 0, 10,  0, 10, 10,  10, 0, 10, // valid Z=10 overhang
          ]),
          3,
        ),
      );
      fuzzyGeom.setIndex([
        0, 1, 2,
        3, 4, 5,
        6, 7, 8,
        -1, 0, 1,
        9, 10, 999,
        9, 10, 11,
      ]);
      const fuzzyCheck = analyzePrintability(fuzzyGeom);
      assert.equal(fuzzyCheck.totalTriangleCount, 1);
      assert.equal(fuzzyCheck.overhangTriangleCount, 1);
      assert.deepEqual(fuzzyCheck.overhangTriangleIndices, [5]);
    });

    it('BUG probe: exact 45-degree OpenSCAD chamfers in binary STL float32 report 0 overhangs while 46-degree faces are flagged', async () => {
      for (const offset of [0, 0.1, 1.3, 3.7]) {
        const stl45 = await compileScadToBinaryStl(`
          union() {
            cube([30, 30, 2]);
            translate([10 + ${offset}, 10 + ${offset}, 0]) cube([4, 4, 6]);
            translate([12 + ${offset}, 12 + ${offset}, 12])
              rotate([45, 0, 0])
                cube([14, 14, 14], center = true);
          }
        `);
        const parsed45 = parseAndCenterStl(stl45);
        const check45 = analyzePrintability(parsed45.geometry);
        assert.equal(check45.floatingIslandCount, 0);
        assert.equal(
          check45.overhangTriangleCount,
          0,
          `exact 45-deg self-supporting OpenSCAD chamfer at offset=${offset} must have 0 overhangs, got ${check45.overhangTriangleCount}`,
        );
        parsed45.geometry.dispose();
      }

      const stl46 = await compileScadToBinaryStl(`
        union() {
          cube([30, 30, 2]);
          translate([10, 10, 0]) cube([4, 4, 6]);
          translate([12, 12, 12])
            rotate([46, 0, 0])
              cube([14, 14, 14], center = true);
        }
      `);
      const parsed46 = parseAndCenterStl(stl46);
      const check46 = analyzePrintability(parsed46.geometry);
      assert.ok(check46.overhangTriangleCount > 0, '46-deg face must still be flagged as >45-deg overhang');
      parsed46.geometry.dispose();
    });

    it('BUG probe: closed watertight meshes with inverted winding analyze outward normals and invalid highlight indices stay clean', async () => {
      // Grounded cube with inverted (clockwise) winding has 0 true overhangs (top Z=10 roof faces +Z outward)
      const normalCube = new THREE.BoxGeometry(10, 10, 10);
      normalCube.translate(0, 0, 5);
      const invertedCube = invertGeometryWinding(normalCube);
      const invCubeCheck = analyzePrintability(invertedCube);
      assert.equal(
        invCubeCheck.overhangTriangleCount,
        0,
        `inverted-winding grounded cube must report 0 overhangs instead of flagging its top roof, got ${invCubeCheck.overhangTriangleCount}`,
      );

      // Grounded cantilevered L-bridge with inverted winding must match outward-wound overhang count
      const bridgeStl = await compileScadToBinaryStl(`
        union() {
          cube([4, 10, 10]);
          translate([4, 0, 7]) cube([12, 10, 3]);
        }
      `);
      const normalBridge = parseAndCenterStl(bridgeStl).geometry;
      const invertedBridge = invertGeometryWinding(normalBridge);
      const normalBridgeCheck = analyzePrintability(normalBridge);
      const invertedBridgeCheck = analyzePrintability(invertedBridge);
      assert.equal(normalBridgeCheck.overhangTriangleCount, 2);
      assert.equal(
        invertedBridgeCheck.overhangTriangleCount,
        normalBridgeCheck.overhangTriangleCount,
        'inverted-winding cantilevered bridge must detect the Z=7 underside overhang rather than the Z=10 top roof',
      );

      // Highlight geometry given only out-of-range indices must not attach a 0-vertex position attribute with +-Infinity bounds
      const emptyHi = buildOverhangHighlightGeometry(normalCube, {
        overhangTriangleCount: 2,
        totalTriangleCount: 12,
        overhangPercent: 16.7,
        floatingIslandCount: 0,
        overhangTriangleIndices: [-1, 999],
        openEdgeCount: 0,
        isWatertight: true,
      });
      assert.equal(emptyHi.getAttribute('position'), undefined);

      normalCube.dispose();
      invertedCube.dispose();
      normalBridge.dispose();
      invertedBridge.dispose();
    });
  });

  describe('4. meshExporter.ts OBJ / GLB serialization, geometry non-mutation & filename checks', () => {
    it('exports valid Wavefront OBJ and binary glTF 2.0 (.glb) without mutating caller geometry and triggers browser downloads', async () => {
      const stlBuffer = await compileScadToBinaryStl('translate([15, -10, 4]) cube([12, 8, 6]);');
      const parsed = parseAndCenterStl(stlBuffer);
      const geometry = parsed.geometry;

      const posSnapshotBefore = new Float32Array(
        (geometry.getAttribute('position').array as Float32Array).slice(),
      );
      const attrNamesBefore = Object.keys(geometry.attributes).sort();

      // 1. Wavefront OBJ verification
      const objText = convertGeometryToObj(geometry);
      assert.ok(objText.includes('o PrintSmithModel'));
      const vertexLines = objText
        .split('\n')
        .filter((line) => line.startsWith('v '));
      const faceLines = objText
        .split('\n')
        .filter((line) => line.startsWith('f '));
      assert.equal(faceLines.length, 12);
      assert.equal(vertexLines.length, 36);

      const reparsedObj = new OBJLoader().parse(objText);
      const objBox = new THREE.Box3().setFromObject(reparsedObj);
      assertNear(objBox.min.x, -6, 1e-4, 'OBJ centered minX');
      assertNear(objBox.max.x, 6, 1e-4, 'OBJ centered maxX');
      assertNear(objBox.min.y, -4, 1e-4, 'OBJ centered minY');
      assertNear(objBox.max.y, 4, 1e-4, 'OBJ centered maxY');
      assertNear(objBox.min.z, 0, 1e-4, 'OBJ centered minZ');
      assertNear(objBox.max.z, 6, 1e-4, 'OBJ centered maxZ');

      // 2. Binary glTF 2.0 (.glb) + exportModelFile verification
      await withBrowserExportShims(async (downloads, flushTimers) => {
        const glbBuffer = await convertGeometryToGlb(geometry);
        const { json, binByteLength } = parseGlbContainer(glbBuffer);
        assert.equal(json.asset.version, '2.0');
        assert.ok(binByteLength >= 36 * 12);
        assert.equal(json.meshes.length, 1);
        const posAccessorIndex = json.meshes[0].primitives[0].attributes.POSITION;
        const posAccessor = json.accessors[posAccessorIndex];
        assert.equal(posAccessor.count, 36);
        assert.equal(posAccessor.type, 'VEC3');
        assert.ok(Array.isArray(posAccessor.min) && posAccessor.min.every((v) => typeof v === 'number'));
        assert.ok(Array.isArray(posAccessor.max) && posAccessor.max.every((v) => typeof v === 'number'));

        // Verify caller geometry was neither mutated nor disposed
        assert.deepEqual(Object.keys(geometry.attributes).sort(), attrNamesBefore);
        assert.deepEqual(
          geometry.getAttribute('position').array as Float32Array,
          posSnapshotBefore,
        );

        await exportModelFile(stlBuffer, geometry, 'model.stl', 'obj');
        await exportModelFile(stlBuffer, geometry, 'model.STL', 'glb');
        await exportModelFile(stlBuffer, geometry, '   ', 'stl');
        await exportModelFile(stlBuffer, geometry, '   ', 'obj');
        await exportModelFile(stlBuffer, geometry, '   ', 'glb');
        await exportModelFile(stlBuffer, geometry, 'foo.v2.stl', 'obj');
        await exportModelFile(stlBuffer, geometry, 'foo.v2.stl', 'glb');

        assert.deepEqual(
          downloads.map((d) => d.fileName),
          [
            'model.obj',
            'model.glb',
            'model.stl',
            'model.obj',
            'model.glb',
            'foo.v2.obj',
            'foo.v2.glb',
          ],
        );
        assert.equal(downloads[0].blob.type, 'text/plain;charset=utf-8');
        assert.equal(downloads[1].blob.type, 'model/gltf-binary');
        assert.equal(downloads[2].blob.type, 'model/stl');
        assert.ok(downloads.every((d) => !d.revoked), 'object URLs stay live until timer fires');
        flushTimers();
        assert.ok(downloads.every((d) => d.revoked), 'object URLs are revoked after timeout');
      });

      geometry.dispose();
    });

    it('BUG probe: meshExporter rejects 0-face indexed & NaN/Infinity geometries and normalizes .stl / cross-extension STL filenames', async () => {
      const zeroFaceIndexed = new THREE.BufferGeometry();
      zeroFaceIndexed.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), 3),
      );
      zeroFaceIndexed.setIndex([]);

      const nanGeom = new THREE.BufferGeometry();
      nanGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([NaN, 0, 0, 10, 0, 0, 0, 10, 0]), 3),
      );

      const infGeom = new THREE.BufferGeometry();
      infGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([Infinity, 0, 0, 10, 0, 0, 0, 10, 0]), 3),
      );

      await withBrowserExportShims(async (downloads) => {
        for (const badGeom of [zeroFaceIndexed, nanGeom, infGeom]) {
          assert.throws(
            () => convertGeometryToObj(badGeom),
            /empty|invalid|finite|triangle/i,
            'convertGeometryToObj must reject 0-face indexed and NaN/Infinity geometries',
          );
          await assert.rejects(
            () => convertGeometryToGlb(badGeom),
            /empty|invalid|finite|triangle/i,
            'convertGeometryToGlb must reject 0-face indexed and NaN/Infinity geometries',
          );
        }

        const validGeom = new THREE.BoxGeometry(10, 10, 10);
        const stlBytes = buildOneTriangleBinaryStl();
        const exactBuf = new Uint8Array(stlBytes).buffer;

        await exportModelFile(exactBuf, validGeom, '.stl', 'stl');
        await exportModelFile(exactBuf, validGeom, 'part.obj', 'stl');
        await exportModelFile(exactBuf, validGeom, 'part.glb', 'stl');

        assert.deepEqual(
          downloads.map((d) => d.fileName),
          ['model.stl', 'part.stl', 'part.stl'],
        );
        validGeom.dispose();
      });
    });
  });
});
