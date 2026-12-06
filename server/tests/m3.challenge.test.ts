import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { generateLithophaneScad } from '../../client/src/lib/lithophaneGenerator';
import { BadRequestError } from '../errors';
import { inspectImageBuffer } from '../services/imageHeader';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VP8_SYNC_CODE = [0x9d, 0x01, 0x2a];
const WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

interface ImageMeta {
  imageId: number;
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: string;
  width: number;
  height: number;
  url: string;
  createdAt: string;
}

interface ProjectDetail {
  projectId: number;
  latestVersion: {
    versionId: number;
    scadCode: string;
    images: { imageId: number; role: string }[];
  };
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  scadCode: string;
  images: { imageId: number; role: string }[];
}

interface StlBounds {
  triangleCount: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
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

function buildGrayscalePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  const maxStep = Math.max(1, width - 1 + (height - 1));
  for (const y of Array.from({ length: height }, (_, index) => index)) {
    const rowStart = y * (1 + width);
    raw[rowStart] = 0;
    for (const x of Array.from({ length: width }, (_, index) => index)) {
      raw[rowStart + 1 + x] = Math.round((255 * (x + y)) / maxStep);
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2, 0);
  return Buffer.concat([Buffer.from([0xff, marker]), length, payload]);
}

function jpegSofPayload(width: number, height: number): Buffer {
  return Buffer.from([
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    1,
    0x11,
    0x00,
  ]);
}

function riffChunk(fourcc: string, payload: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length, 0);
  const padding = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(fourcc, 'ascii'), size, payload, padding]);
}

function buildWebpContainer(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(body.length + 4, 0);
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    riffSize,
    Buffer.from('WEBP', 'ascii'),
    body,
  ]);
}

async function compileScadBounds(
  scadCode: string,
  imageName: string,
  pngBytes: Buffer,
): Promise<StlBounds> {
  const instance = await OpenSCAD({
    noInitialRun: true,
    print: () => {},
    printErr: () => {},
    instantiateWasm: (imports: unknown, receiveInstance: (instance: unknown) => void) => {
      return WebAssembly.instantiate(readFileSync(WASM_PATH), imports as WebAssembly.Imports).then(
        (result) => {
          receiveInstance(result.instance);
          return result.instance.exports;
        },
      );
    },
  });

  instance.FS.writeFile(`/${imageName}`, pngBytes);
  instance.FS.writeFile('/input.scad', scadCode);
  const exitCode = instance.callMain([
    '/input.scad',
    '--backend=manifold',
    '--export-format=binstl',
    '-o',
    '/output.stl',
  ]);
  assert.equal(exitCode, 0);

  const stl = instance.FS.readFile('/output.stl', { encoding: 'binary' });
  assert.ok(stl.byteLength > 84, 'compiled binary STL must contain at least one triangle');

  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);
  assert.ok(triangleCount > 0);

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (const triangleIndex of Array.from({ length: triangleCount }, (_, index) => index)) {
    const vertexBlockStart = 84 + triangleIndex * 50 + 12;
    for (const vertexOffset of [0, 12, 24]) {
      const base = vertexBlockStart + vertexOffset;
      const x = view.getFloat32(base, true);
      const y = view.getFloat32(base + 4, true);
      const z = view.getFloat32(base + 8, true);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
  }

  return { triangleCount, minX, maxX, minY, maxY, minZ, maxZ };
}

describe('Milestone 3 adversarial challenge', () => {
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

  describe('Multipart upload error mapping and middleware ordering', () => {
    it('BUG probe: malformed multipart requests (missing boundary, truncated stream, malformed part header) return 400 JSON { error }, never 500', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Multipart Fuzz');
      const uploadPath = `/api/projects/${project.projectId}/images`;

      const missingBoundary = await alice
        .post(uploadPath)
        .set('Content-Type', 'multipart/form-data')
        .send('--boundary\r\n--boundary--\r\n');
      assertErrorJson(missingBoundary, 400);

      const truncatedMultipart = await alice
        .post(uploadPath)
        .set('Content-Type', 'multipart/form-data; boundary=testbound')
        .send(
          '--testbound\r\n' +
            'Content-Disposition: form-data; name="file"; filename="cut.png"\r\n' +
            'Content-Type: image/png\r\n\r\n' +
            'incomplete-stream-with-no-closing-boundary',
        );
      assertErrorJson(truncatedMultipart, 400);

      const malformedPartHeader = await alice
        .post(uploadPath)
        .set('Content-Type', 'multipart/form-data; boundary=testbound')
        .send('--testbound\r\nHeaderWithoutColon\r\n\r\npayload\r\n--testbound--\r\n');
      assertErrorJson(malformedPartHeader, 400);
    });

    it('BUG probe: POST /api/projects/:projectId/images rejects invalid projectId and non-owners with 404 before multer parses multipart fields', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const privateProject = await createProject(alice, 'Alice Private');
      const publicProject = await createProject(alice, 'Alice Public');
      const publishRes = await alice
        .patch(`/api/projects/${publicProject.projectId}`)
        .send({ visibility: 'public' });
      assert.equal(publishRes.status, 200);

      const smallPng = buildHeaderPng(8, 8);

      // Invalid route IDs must 404 before multer inspects field names.
      for (const badId of ['abc', '0', '-5', '1e2', '2147483648']) {
        const res = await alice
          .post(`/api/projects/${badId}/images`)
          .attach('unexpectedField', smallPng, {
            filename: 'probe.png',
            contentType: 'image/png',
          });
        assertErrorJson(res, 404);
      }

      // Non-owners on private, public, and missing projects must uniformly get 404
      // before multer parses/buffers multipart uploads or rejects field names with 400.
      for (const targetProjectId of [
        privateProject.projectId,
        publicProject.projectId,
        999999,
      ]) {
        const res = await bob
          .post(`/api/projects/${targetProjectId}/images`)
          .attach('unexpectedField', smallPng, {
            filename: 'probe.png',
            contentType: 'image/png',
          });
        assertErrorJson(res, 404);
      }
    });

    it('rejects invalid derivedFromImageId values (scientific, hex, >32-bit, non-positive, padded, repeated array, cross-project public) with 400', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const aliceProject = await createProject(alice, 'Alice Target');
      const bobPublicProject = await createProject(bob, 'Bob Public');
      await bob.patch(`/api/projects/${bobPublicProject.projectId}`).send({ visibility: 'public' });

      const png = buildHeaderPng(16, 16);
      const bobUploaded = await bob
        .post(`/api/projects/${bobPublicProject.projectId}/images`)
        .attach('file', png, { filename: 'bob.png', contentType: 'image/png' });
      assert.equal(bobUploaded.status, 201);
      const bobImage = bobUploaded.body.image as ImageMeta;

      const aliceBase = await alice
        .post(`/api/projects/${aliceProject.projectId}/images`)
        .attach('file', png, { filename: 'base.png', contentType: 'image/png' })
        .field('derivedFromImageId', '');
      assert.equal(aliceBase.status, 201);
      const baseImage = aliceBase.body.image as ImageMeta;
      assert.equal(baseImage.derivedFromImageId, null);

      const invalidDerivedValues = [
        '0',
        '-1',
        '1e2',
        '0x1',
        '2147483648',
        '999999999999',
        ` ${baseImage.imageId} `,
        `${baseImage.imageId}.0`,
        String(bobImage.imageId),
      ];

      for (const rawValue of invalidDerivedValues) {
        const res = await alice
          .post(`/api/projects/${aliceProject.projectId}/images`)
          .attach('file', png, { filename: 'child.png', contentType: 'image/png' })
          .field('derivedFromImageId', rawValue);
        assertErrorJson(res, 400);
      }

      // Repeated multipart field with the same valid ID creates an array in req.body.
      const repeatedField = await alice
        .post(`/api/projects/${aliceProject.projectId}/images`)
        .attach('file', png, { filename: 'dup.png', contentType: 'image/png' })
        .field('derivedFromImageId', String(baseImage.imageId))
        .field('derivedFromImageId', String(baseImage.imageId));
      assertErrorJson(repeatedField, 400);
    });

    it('rejects whitespace-only and >255-char filenames with 400 and ignores spoofed width/height form fields', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Filename Bounds');
      const png = buildHeaderPng(42, 24);

      const whitespaceFilename = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', png, { filename: '    ', contentType: 'image/png' });
      assertErrorJson(whitespaceFilename, 400);

      const tooLongFilename = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', png, { filename: `${'a'.repeat(252)}.png`, contentType: 'image/png' });
      assertErrorJson(tooLongFilename, 400);

      const exact255Name = `${'b'.repeat(251)}.png`;
      const validUpload = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', png, { filename: `  ${exact255Name}  `, contentType: 'image/png' })
        .field('width', '9999')
        .field('height', '8888')
        .field('mimeType', 'image/webp');
      assert.equal(validUpload.status, 201);
      const stored = validUpload.body.image as ImageMeta;
      assert.equal(stored.originalFilename, exact255Name);
      assert.equal(stored.width, 42);
      assert.equal(stored.height, 24);
      assert.equal(stored.mimeType, 'image/png');
    });
  });

  describe('Image asset visibility lifecycle and response security headers', () => {
    it('returns uniform 404 JSON when a public project is unpublished back to private or deleted', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const project = await createProject(alice, 'Visibility Toggle');

      const uploaded = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', buildHeaderPng(20, 10), {
          filename: 'toggle.png',
          contentType: 'image/png',
        });
      assert.equal(uploaded.status, 201);
      const image = uploaded.body.image as ImageMeta;

      await alice.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });
      assert.equal((await bob.get(image.url)).status, 200);

      // Unpublishing must immediately restore 404 secrecy on both list and binary asset routes.
      await alice.patch(`/api/projects/${project.projectId}`).send({ visibility: 'private' });
      assertErrorJson(await bob.get(`/api/projects/${project.projectId}/images`), 404);
      assertErrorJson(await bob.get(image.url), 404);
      assertErrorJson(await request(app).get(image.url), 404);

      await alice.delete(`/api/projects/${project.projectId}`);
      assertErrorJson(await alice.get(image.url), 404);
    });

    it('BUG probe: GET /api/images/:imageId sets X-Content-Type-Options: nosniff on served image bytes', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Polyglot Defense');

      // A PNG containing HTML/script bytes inside a tEXt chunk passes header checks
      // and is stored verbatim; serving it without nosniff exposes raw-navigation sniffing.
      const polyglotPng = Buffer.concat([
        PNG_SIGNATURE,
        pngChunk('IHDR', Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 0, 0, 0, 0])),
        pngChunk('tEXt', Buffer.from('Comment\0<html><script>alert(1)</script></html>', 'ascii')),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);

      const uploaded = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', polyglotPng, { filename: 'polyglot.png', contentType: 'image/png' });
      assert.equal(uploaded.status, 201);
      const image = uploaded.body.image as ImageMeta;

      const fetched = await alice.get(image.url);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.headers['content-type'], 'image/png');
      assert.equal(fetched.headers['cache-control'], 'private, max-age=3600');
      assert.equal(fetched.headers['x-content-type-options'], 'nosniff');
    });
  });

  describe('inspectImageBuffer binary header parser edge cases', () => {
    it('BUG probe: inspectImageBuffer rejects corrupt JPEG marker streams (missing 0xFF prefix, EOI before SOF, truncated SOF segment)', () => {
      // 1. After APP0 (length=2), byte 0xc0 appears WITHOUT a 0xff marker prefix.
      const missingMarkerPrefix = Buffer.from([
        0xff, 0xd8, // SOI
        0xff, 0xe0, 0x00, 0x02, // empty APP0 segment
        0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20, 0x00, 0x40, 0x01, 0x01, 0x11, 0x00, // NO 0xff!
        0xff, 0xd9,
      ]);
      assert.throws(() => inspectImageBuffer(missingMarkerPrefix), BadRequestError);

      // 2. EOI (0xff 0xd9) terminates the JPEG before any SOFn, followed by trailing bytes.
      const eoiBeforeSof = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x02]),
        jpegSegment(0xc0, jpegSofPayload(64, 32)),
      ]);
      assert.throws(() => inspectImageBuffer(eoiBeforeSof), BadRequestError);

      // 3. SOF0 declares segmentLength = 2 (0 payload bytes), followed by unrelated bytes.
      const bogusSofLength = Buffer.from([
        0xff, 0xd8,
        0xff, 0xc0, 0x00, 0x02, // Lf = 2 (< 7 minimum for length + precision + height + width)
        0x08, 0x00, 0x10, 0x00, 0x10, 0xff, 0xd9,
      ]);
      assert.throws(() => inspectImageBuffer(bogusSofLength), BadRequestError);
    });

    it('BUG probe: inspectImageBuffer rejects WebP chunks whose chunkSize is smaller than header payload or extends past buffer end', () => {
      // 1. VP8X chunk declares chunkSize = 0; dimensions must not be read from the next chunk.
      const zeroLengthVp8x = buildWebpContainer([
        Buffer.from([
          0x56, 0x50, 0x38, 0x58, // 'VP8X'
          0x00, 0x00, 0x00, 0x00, // chunkSize = 0 (invalid; VP8X requires 10 bytes)
        ]),
        riffChunk('JUNK', Buffer.from([0x10, 0x00, 0x00, 0x20, 0x00, 0x00])),
      ]);
      assert.throws(() => inspectImageBuffer(zeroLengthVp8x), BadRequestError);

      // 2. VP8 lossy chunk declares chunkSize = 4 (< 10), bleeding into following JUNK bytes.
      const undersizedVp8 = buildWebpContainer([
        Buffer.from([
          0x56, 0x50, 0x38, 0x20, // 'VP8 '
          0x04, 0x00, 0x00, 0x00, // chunkSize = 4
          0x10, 0x00, 0x00, 0x9d,
        ]),
        Buffer.from([0x01, 0x2a, 0x40, 0x00, 0x30, 0x00]),
      ]);
      assert.throws(() => inspectImageBuffer(undersizedVp8), BadRequestError);

      // 3. Truncated VP8 chunk where chunkSize <= buffer.length (24 <= 30)
      //    but dataOffset + chunkSize > buffer.length (20 + 24 = 44 > 30).
      const truncatedVp8Payload = Buffer.alloc(10);
      truncatedVp8Payload[3] = VP8_SYNC_CODE[0];
      truncatedVp8Payload[4] = VP8_SYNC_CODE[1];
      truncatedVp8Payload[5] = VP8_SYNC_CODE[2];
      truncatedVp8Payload.writeUInt16LE(100, 6);
      truncatedVp8Payload.writeUInt16LE(80, 8);
      const truncatedVp8 = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([0x24, 0x00, 0x00, 0x00]),
        Buffer.from('WEBP', 'ascii'),
        Buffer.from('VP8 ', 'ascii'),
        Buffer.from([24, 0x00, 0x00, 0x00]), // claims 24 bytes, only 10 bytes follow
        truncatedVp8Payload,
      ]);
      assert.throws(() => inspectImageBuffer(truncatedVp8), BadRequestError);
    });

    it('BUG probe: inspectImageBuffer rejects PNG headers whose IHDR chunk length is not 13 or whose IHDR chunk is truncated', () => {
      const bogusIhdrLength = Buffer.concat([
        PNG_SIGNATURE,
        Buffer.from([0x00, 0x00, 0x00, 0x00]), // chunk length 0 instead of 13
        Buffer.from('IHDR', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10]),
      ]);
      assert.throws(() => inspectImageBuffer(bogusIhdrLength), BadRequestError);
    });

    it('skips embedded SOF0 markers inside JPEG APP1 EXIF thumbnails and handles odd-padded WebP chunks', () => {
      const embeddedThumbnailJpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        jpegSegment(0xc0, jpegSofPayload(160, 120)),
        Buffer.from([0xff, 0xd9]),
      ]);
      const exifApp1Payload = Buffer.concat([
        Buffer.from('Exif\0\0', 'ascii'),
        embeddedThumbnailJpeg,
      ]);
      const mainJpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        jpegSegment(0xe1, exifApp1Payload),
        Buffer.from([0xff, 0xff]), // legal 0xFF fill bytes before marker
        jpegSegment(0xc0, jpegSofPayload(1024, 768)),
        Buffer.from([0xff, 0xd9]),
      ]);
      assert.deepEqual(inspectImageBuffer(mainJpeg), {
        mimeType: 'image/jpeg',
        width: 1024,
        height: 768,
      });

      // Odd-sized metadata chunk (5 bytes + 1 RIFF pad byte) before lossless VP8L.
      const vp8lPayload = Buffer.alloc(5);
      vp8lPayload[0] = 0x2f;
      vp8lPayload.writeUInt32LE(299 + 199 * 0x4000, 1);
      const oddPaddedWebp = buildWebpContainer([
        riffChunk('JUNK', Buffer.from([1, 2, 3, 4, 5])),
        riffChunk('VP8L', vp8lPayload),
      ]);
      assert.deepEqual(inspectImageBuffer(oddPaddedWebp), {
        mimeType: 'image/webp',
        width: 300,
        height: 200,
      });
    });
  });

  describe('Lithophane OpenSCAD generator and WASM geometry bounds', () => {
    it('BUG probe: generateLithophaneScad rejects sub-precision values that round to zero/equal thickness or overflow depthMm to Infinity', () => {
      // minThicknessMm = 0.00004 rounds via toFixed(4) to `min_t = 0;`.
      assert.throws(() =>
        generateLithophaneScad(1, 10, 10, {
          widthMm: 40,
          minThicknessMm: 0.00004,
          maxThicknessMm: 3,
          invert: true,
          borderWidthMm: 0,
        }),
      );

      // maxThicknessMm = 1.00004 with minThicknessMm = 1 rounds to `min_t = 1; max_t = 1;` (zero Z scale).
      assert.throws(() =>
        generateLithophaneScad(1, 10, 10, {
          widthMm: 40,
          minThicknessMm: 1,
          maxThicknessMm: 1.00004,
          invert: true,
          borderWidthMm: 0,
        }),
      );

      // widthMm = 1e308 with tall aspect ratio overflows depthMm to `depth = Infinity;`.
      assert.throws(() =>
        generateLithophaneScad(1, 2, 300, {
          widthMm: 1e308,
          minThicknessMm: 1,
          maxThicknessMm: 3,
          invert: true,
          borderWidthMm: 0,
        }),
      );
    });

    it('BUG probe: generateLithophaneScad keeps compiled STL non-negative (minZ >= 0) when maxThicknessMm > 101 * minThicknessMm', async () => {
      const scad = generateLithophaneScad(9, 6, 6, {
        widthMm: 30,
        minThicknessMm: 0.1,
        maxThicknessMm: 15,
        invert: true,
        borderWidthMm: 2,
      });
      const bounds = await compileScadBounds(scad, 'img_9.png', buildGrayscalePng(6, 6));
      assert.ok(
        bounds.minZ >= -0.0001,
        `expected flat build-plate bottom minZ >= 0, got minZ=${bounds.minZ}`,
      );
      assert.ok(Math.abs(bounds.maxZ - 15) < 0.01);
    });

    it('compiles invert=false and bordered lithophanes into valid binary STLs matching outer X/Y/Z bounds', async () => {
      const scad = generateLithophaneScad(5, 6, 4, {
        widthMm: 30,
        minThicknessMm: 0.8,
        maxThicknessMm: 3,
        invert: false,
        borderWidthMm: 2,
      });
      const bounds = await compileScadBounds(scad, 'img_5.png', buildGrayscalePng(6, 4));
      assert.ok(Math.abs(bounds.minX - 0) < 0.001);
      assert.ok(Math.abs(bounds.maxX - 34) < 0.01);
      assert.ok(Math.abs(bounds.minY - 0) < 0.001);
      assert.ok(Math.abs(bounds.maxY - 22) < 0.01);
      assert.ok(Math.abs(bounds.minZ - 0) < 0.001);
      assert.ok(Math.abs(bounds.maxZ - 3) < 0.01);
    });
  });

  describe('image_edit version lineage and geometry derivation', () => {
    it('replaces geometry image links on source=image_edit while ignoring commented-out ancestor references', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Image Edit Lineage');

      const upload1 = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', buildHeaderPng(60, 40), {
          filename: 'orig.png',
          contentType: 'image/png',
        });
      assert.equal(upload1.status, 201);
      const orig = upload1.body.image as ImageMeta;

      const upload2 = await alice
        .post(`/api/projects/${project.projectId}/images`)
        .attach('file', buildHeaderPng(60, 40), {
          filename: 'orig-edited.png',
          contentType: 'image/png',
        })
        .field('derivedFromImageId', String(orig.imageId));
      assert.equal(upload2.status, 201);
      const edited = upload2.body.image as ImageMeta;

      const v2Res = await alice.post(`/api/projects/${project.projectId}/versions`).send({
        scadCode: `// Previous: img_${orig.imageId}.png\nsurface(file = "img_${orig.imageId}.png", invert = true);\ncube(10);`,
        source: 'lithophane',
        prompt: 'Initial lithophane',
      });
      assert.equal(v2Res.status, 201);
      const v2 = v2Res.body.version as VersionDetail;
      assert.deepEqual(v2.images, [{ imageId: orig.imageId, role: 'geometry' }]);

      const v3Res = await alice.post(`/api/projects/${project.projectId}/versions`).send({
        scadCode: `// Previous: img_${orig.imageId}.png\nsurface(file = "img_${edited.imageId}.png", invert = true);\ncube(10);`,
        source: 'image_edit',
        prompt: 'Updated image to orig-edited.png',
      });
      assert.equal(v3Res.status, 201);
      const v3 = v3Res.body.version as VersionDetail;
      assert.equal(v3.versionNumber, 3);
      assert.equal(v3.parentVersionId, v2.versionId);
      assert.equal(v3.source, 'image_edit');
      assert.deepEqual(v3.images, [{ imageId: edited.imageId, role: 'geometry' }]);
    });
  });
});
