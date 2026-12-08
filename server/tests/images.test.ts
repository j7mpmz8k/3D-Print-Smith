import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// Response shapes from ARCHITECTURE.md section 9.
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

interface VersionDetail {
  versionId: number;
  source: string;
  images: { imageId: number; role: string }[];
}

interface ProjectDetail {
  projectId: number;
  latestVersion: { versionId: number };
}

interface UploadFile {
  data: Buffer;
  filename: string;
  contentType: string;
}

function imageOf(response: request.Response): ImageMeta {
  return response.body.image as ImageMeta;
}

function imagesOf(response: request.Response): ImageMeta[] {
  return response.body.images as ImageMeta[];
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

// Multipart upload helper: the part content type is set explicitly so tests
// can spoof it, and derivedFromImageId is sent only when non-null.
async function uploadImage(
  caller: request.Agent,
  projectId: number,
  file: UploadFile,
  derivedFromImageId: number | null,
): Promise<request.Response> {
  const upload = caller
    .post(`/api/projects/${projectId}/images`)
    .attach('file', file.data, {
      filename: file.filename,
      contentType: file.contentType,
    });
  if (derivedFromImageId !== null) {
    upload.field('derivedFromImageId', String(derivedFromImageId));
  }
  return await upload;
}

// ---------------------------------------------------------------------------
// Minimal but structurally valid image builders (no fixture files on disk).

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

// Grayscale PNG: signature + IHDR(width, height) + optional tEXt padding + IEND.
function buildPng(width: number, height: number, paddingBytes: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // color type: grayscale
  header[10] = 0; // compression
  header[11] = 0; // filter
  header[12] = 0; // interlace
  const chunks: Buffer[] = [signature, pngChunk('IHDR', header)];
  if (paddingBytes > 0) {
    const text = Buffer.concat([
      Buffer.from('Comment\0', 'ascii'),
      Buffer.alloc(paddingBytes, 0x61),
    ]);
    chunks.push(pngChunk('tEXt', text));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function jpegMarker(marker: number, payload: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), length, payload]);
}

// JPEG: SOI + JFIF APP0 + SOF0 carrying the true width/height + EOI.
function buildJpeg(width: number, height: number): Buffer {
  const jfif = Buffer.concat([
    Buffer.from('JFIF\0', 'ascii'),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  ]);
  const sof0 = Buffer.alloc(15);
  sof0[0] = 8; // sample precision
  sof0.writeUInt16BE(height, 1);
  sof0.writeUInt16BE(width, 3);
  sof0[5] = 3; // three components: Y, Cb, Cr
  sof0[6] = 1;
  sof0[7] = 0x22;
  sof0[8] = 0x00;
  sof0[9] = 2;
  sof0[10] = 0x11;
  sof0[11] = 0x00;
  sof0[12] = 3;
  sof0[13] = 0x11;
  sof0[14] = 0x00;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    jpegMarker(0xe0, jfif),
    jpegMarker(0xc0, sof0),
    Buffer.from([0xff, 0xd9]), // EOI
  ]);
}

// Lossy WebP following libwebp's VP8GetInfo layout: a 3-byte frame tag
// (keyframe, profile 0, visible frame, zero-length partition), the
// 0x9d 0x01 0x2a sync code, then little-endian 14-bit width and height.
function buildWebp(width: number, height: number): Buffer {
  const frame = Buffer.alloc(10);
  frame[0] = 0x10;
  frame[3] = 0x9d;
  frame[4] = 0x01;
  frame[5] = 0x2a;
  frame.writeUInt16LE(width & 0x3fff, 6);
  frame.writeUInt16LE(height & 0x3fff, 8);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(4 + 8 + frame.length);
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(frame.length);
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    riffSize,
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8 ', 'ascii'),
    chunkSize,
    frame,
  ]);
}

// Table and column names are compile-time constants from this file, never input.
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

describe('images API', () => {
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

  it('lets the owner upload a PNG, lists images newest first, and serves raw bytes', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Photo Library');

    const photo = buildPng(64, 48, 0);
    const uploaded = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: photo, filename: 'photo.png', contentType: 'image/png' },
      null,
    );
    assert.equal(uploaded.status, 201);
    assert.deepEqual(Object.keys(uploaded.body), ['image']);

    const image = imageOf(uploaded);
    assert.ok(image.imageId > 0);
    assert.equal(image.projectId, project.projectId);
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.width, 64);
    assert.equal(image.height, 48);
    assert.equal(image.url, `/api/images/${image.imageId}`);
    assert.equal(image.derivedFromImageId, null);
    assert.equal(image.originalFilename, 'photo.png');
    assert.ok(!Number.isNaN(Date.parse(image.createdAt)), 'createdAt should be a timestamp');

    const second = buildPng(32, 32, 0);
    const secondUpload = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: second, filename: 'second.png', contentType: 'image/png' },
      null,
    );
    assert.equal(secondUpload.status, 201);
    const secondImage = imageOf(secondUpload);

    const listed = await aliceAgent.get(`/api/projects/${project.projectId}/images`);
    assert.equal(listed.status, 200);
    assert.deepEqual(Object.keys(listed.body), ['images']);
    const images = imagesOf(listed);
    assert.equal(images.length, 2);
    assert.deepEqual(
      images.map((item) => item.imageId),
      [secondImage.imageId, image.imageId],
      'the list must be newest first',
    );
    for (const item of images) {
      assert.deepEqual(Object.keys(item).sort(), [
        'createdAt',
        'derivedFromImageId',
        'height',
        'imageId',
        'mimeType',
        'originalFilename',
        'projectId',
        'url',
        'width',
      ], 'the list must carry metadata only, never binary data');
    }

    const fetched = await aliceAgent.get(`/api/images/${image.imageId}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers['content-type'], 'image/png');
    assert.equal(fetched.headers['cache-control'], 'private, max-age=3600');
    const fetchedBytes: Buffer = fetched.body;
    assert.ok(Buffer.isBuffer(fetchedBytes));
    assert.ok(fetchedBytes.equals(photo), 'the served bytes must match the uploaded PNG');
  });

  it('derives the true mime type and dimensions from magic bytes when the part content type is spoofed', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Spoof Check');

    const pngSpoofed = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(64, 48, 0), filename: 'sneaky.png', contentType: 'text/plain' },
      null,
    );
    assert.equal(pngSpoofed.status, 201);
    const pngImage = imageOf(pngSpoofed);
    assert.equal(pngImage.mimeType, 'image/png');
    assert.equal(pngImage.width, 64);
    assert.equal(pngImage.height, 48);

    const jpegSpoofed = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildJpeg(240, 160), filename: 'sneaky.png', contentType: 'image/png' },
      null,
    );
    assert.equal(jpegSpoofed.status, 201);
    const jpegImage = imageOf(jpegSpoofed);
    assert.equal(jpegImage.mimeType, 'image/jpeg');
    assert.equal(jpegImage.width, 240);
    assert.equal(jpegImage.height, 160);

    const webpSpoofed = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildWebp(48, 32), filename: 'sneaky.bin', contentType: 'application/octet-stream' },
      null,
    );
    assert.equal(webpSpoofed.status, 201);
    const webpImage = imageOf(webpSpoofed);
    assert.equal(webpImage.mimeType, 'image/webp');
    assert.equal(webpImage.width, 48);
    assert.equal(webpImage.height, 32);
  });

  it('accepts a same-project derivedFromImageId and rejects foreign or missing ones with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const aliceProject = await createProject(aliceAgent, 'Original');
    const bobProject = await createProject(bobAgent, 'Bob Project');

    const base = await uploadImage(
      aliceAgent,
      aliceProject.projectId,
      { data: buildPng(16, 16, 0), filename: 'base.png', contentType: 'image/png' },
      null,
    );
    assert.equal(base.status, 201);
    const baseImage = imageOf(base);

    const bobUpload = await uploadImage(
      bobAgent,
      bobProject.projectId,
      { data: buildPng(16, 16, 0), filename: 'bob.png', contentType: 'image/png' },
      null,
    );
    assert.equal(bobUpload.status, 201);
    const bobImage = imageOf(bobUpload);

    const derived = await uploadImage(
      aliceAgent,
      aliceProject.projectId,
      { data: buildPng(32, 32, 0), filename: 'derived.png', contentType: 'image/png' },
      baseImage.imageId,
    );
    assert.equal(derived.status, 201);
    assert.equal(imageOf(derived).derivedFromImageId, baseImage.imageId);

    assertErrorJson(
      await uploadImage(
        aliceAgent,
        aliceProject.projectId,
        { data: buildPng(32, 32, 0), filename: 'foreign.png', contentType: 'image/png' },
        bobImage.imageId,
      ),
      400,
    );

    assertErrorJson(
      await uploadImage(
        aliceAgent,
        aliceProject.projectId,
        { data: buildPng(32, 32, 0), filename: 'missing.png', contentType: 'image/png' },
        999999,
      ),
      400,
    );

    const listed = imagesOf(await aliceAgent.get(`/api/projects/${aliceProject.projectId}/images`));
    assert.equal(listed.length, 2, 'rejected derivations must not store images');
  });

  it('rejects non-image files, missing files and uploads over 10 MB', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Guarded');

    const notAnImage = Buffer.from('This is plain text, not a PNG.', 'utf8');
    assertErrorJson(
      await uploadImage(
        aliceAgent,
        project.projectId,
        { data: notAnImage, filename: 'fake.png', contentType: 'image/png' },
        null,
      ),
      400,
    );

    const truncatedPng = buildPng(8, 8, 0).subarray(0, 12);
    assertErrorJson(
      await uploadImage(
        aliceAgent,
        project.projectId,
        { data: truncatedPng, filename: 'truncated.png', contentType: 'image/png' },
        null,
      ),
      400,
    );

    const noFilePart = await aliceAgent
      .post(`/api/projects/${project.projectId}/images`)
      .field('note', 'there is no file in this request');
    assertErrorJson(noFilePart, 400);

    const oversized = buildPng(8, 8, MAX_UPLOAD_BYTES);
    assertErrorJson(
      await uploadImage(
        aliceAgent,
        project.projectId,
        { data: oversized, filename: 'huge.png', contentType: 'image/png' },
        null,
      ),
      413,
    );

    const listed = imagesOf(await aliceAgent.get(`/api/projects/${project.projectId}/images`));
    assert.deepEqual(listed, [], 'rejected uploads must not store images');
  });

  it('rejects filenames containing NUL or control characters with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Filenames');
    const png = buildPng(8, 8, 0);

    assertErrorJson(
      await uploadImage(
        aliceAgent,
        project.projectId,
        { data: png, filename: 'bad\u0000name.png', contentType: 'image/png' },
        null,
      ),
      400,
    );

    assertErrorJson(
      await uploadImage(
        aliceAgent,
        project.projectId,
        { data: png, filename: 'bad\u0001name.png', contentType: 'image/png' },
        null,
      ),
      400,
    );

    const listed = imagesOf(await aliceAgent.get(`/api/projects/${project.projectId}/images`));
    assert.deepEqual(listed, [], 'rejected filenames must not store images');
  });

  it('hides private images from non-owners and anonymous callers while public images stay readable', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(aliceAgent, 'Secret Photos');

    const uploaded = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(16, 16, 0), filename: 'private.png', contentType: 'image/png' },
      null,
    );
    assert.equal(uploaded.status, 201);
    const image = imageOf(uploaded);
    const listPath = `/api/projects/${project.projectId}/images`;
    const imagePath = `/api/images/${image.imageId}`;

    assertErrorJson(await bobAgent.get(listPath), 404);
    const bobPrivateImage = await bobAgent.get(imagePath);
    assertErrorJson(bobPrivateImage, 404);
    assertErrorJson(await request(app).get(listPath), 404);
    const anonPrivateImage = await request(app).get(imagePath);
    assertErrorJson(anonPrivateImage, 404);
    const missingImage = await request(app).get('/api/images/999999');
    assertErrorJson(missingImage, 404);
    assert.deepEqual(bobPrivateImage.body, { error: 'Image not found' });
    assert.deepEqual(anonPrivateImage.body, { error: 'Image not found' });
    assert.deepEqual(missingImage.body, { error: 'Image not found' });

    const published = await aliceAgent
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const publicList = await request(app).get(listPath);
    assert.equal(publicList.status, 200);
    assert.equal(imagesOf(publicList).length, 1);
    const publicImage = await request(app).get(imagePath);
    assert.equal(publicImage.status, 200);
    assert.equal(publicImage.headers['content-type'], 'image/png');

    assertErrorJson(
      await uploadImage(
        bobAgent,
        project.projectId,
        { data: buildPng(8, 8, 0), filename: 'intruder.png', contentType: 'image/png' },
        null,
      ),
      404,
    );

    assertErrorJson(
      await uploadImage(
        request(app),
        project.projectId,
        { data: buildPng(8, 8, 0), filename: 'anon.png', contentType: 'image/png' },
        null,
      ),
      401,
    );

    assertErrorJson(await aliceAgent.get('/api/images/abc'), 404);
    assertErrorJson(await aliceAgent.get('/api/images/2147483648'), 404);

    const listed = imagesOf(await aliceAgent.get(listPath));
    assert.equal(listed.length, 1, 'rejected uploads must not add images');
  });

  it('derives geometry links from img_<id>.png code and cascades project deletes', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Lithophane Plate');

    const uploaded = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(64, 64, 0), filename: 'litho.png', contentType: 'image/png' },
      null,
    );
    assert.equal(uploaded.status, 201);
    const image = imageOf(uploaded);

    const saved = await aliceAgent
      .post(`/api/projects/${project.projectId}/versions`)
      .send({
        scadCode:
          `translate([0, 0, 1]) surface(file = "img_${image.imageId}.png", invert = true);\n` +
          'cube(40);',
        source: 'lithophane',
        prompt: null,
      });
    assert.equal(saved.status, 201);
    const version = versionOf(saved);
    assert.equal(version.source, 'lithophane');
    assert.deepEqual(version.images, [{ imageId: image.imageId, role: 'geometry' }]);

    const detailResponse = await aliceAgent.get(
      `/api/projects/${project.projectId}/versions/${version.versionId}`,
    );
    assert.equal(detailResponse.status, 200);
    assert.deepEqual(versionOf(detailResponse).images, [
      { imageId: image.imageId, role: 'geometry' },
    ]);

    const deleted = await aliceAgent.delete(`/api/projects/${project.projectId}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    assert.equal(await countRowsWhere(pool, 'versions', 'project_id', project.projectId), 0);
    assert.equal(await countRowsWhere(pool, 'images', 'project_id', project.projectId), 0);
    assert.equal(await countRowsWhere(pool, 'version_images', 'image_id', image.imageId), 0);
    assertErrorJson(await aliceAgent.get(`/api/projects/${project.projectId}`), 404);
  });

  it('lets the owner delete an unused image and nulls derivedFromImageId on child images', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Delete Unused');

    const parentResp = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(32, 32, 0), filename: 'parent.png', contentType: 'image/png' },
      null,
    );
    assert.equal(parentResp.status, 201);
    const parent = imageOf(parentResp);

    const childResp = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(32, 32, 0), filename: 'child.png', contentType: 'image/png' },
      parent.imageId,
    );
    assert.equal(childResp.status, 201);
    const child = imageOf(childResp);
    assert.equal(child.derivedFromImageId, parent.imageId);

    const deleted = await aliceAgent.delete(`/api/images/${parent.imageId}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    assertErrorJson(await aliceAgent.get(`/api/images/${parent.imageId}`), 404);
    assertErrorJson(await aliceAgent.delete(`/api/images/${parent.imageId}`), 404);

    const remaining = imagesOf(await aliceAgent.get(`/api/projects/${project.projectId}/images`));
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].imageId, child.imageId);
    assert.equal(remaining[0].derivedFromImageId, null);
  });

  it('rejects deleting an image referenced by a saved version with 409 and preserves the image', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Referenced Images');

    const geoResp = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(32, 32, 0), filename: 'geo.png', contentType: 'image/png' },
      null,
    );
    assert.equal(geoResp.status, 201);
    const geoImage = imageOf(geoResp);

    const refResp = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(32, 32, 0), filename: 'ref.png', contentType: 'image/png' },
      null,
    );
    assert.equal(refResp.status, 201);
    const refImage = imageOf(refResp);

    const saved = await aliceAgent
      .post(`/api/projects/${project.projectId}/versions`)
      .send({
        scadCode: `surface(file = "img_${geoImage.imageId}.png", invert = true);\ncube(10);`,
        source: 'lithophane',
        prompt: null,
      });
    assert.equal(saved.status, 201);
    const version = versionOf(saved);

    // Link refImage as a reference image on the saved version (as AI generation does).
    await pool.query(
      'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
      [version.versionId, refImage.imageId, 'reference'],
    );

    const geoDelete = await aliceAgent.delete(`/api/images/${geoImage.imageId}`);
    assertErrorJson(geoDelete, 409);

    const refDelete = await aliceAgent.delete(`/api/images/${refImage.imageId}`);
    assertErrorJson(refDelete, 409);

    const remaining = imagesOf(await aliceAgent.get(`/api/projects/${project.projectId}/images`));
    assert.equal(remaining.length, 2, 'referenced images must remain after 409');
    assert.equal((await aliceAgent.get(`/api/images/${geoImage.imageId}`)).status, 200);
    assert.equal((await aliceAgent.get(`/api/images/${refImage.imageId}`)).status, 200);
  });

  it('blocks anonymous, non-owner, and invalid image delete requests without leaking existence', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(aliceAgent, 'Delete Auth');

    const uploaded = await uploadImage(
      aliceAgent,
      project.projectId,
      { data: buildPng(16, 16, 0), filename: 'guarded.png', contentType: 'image/png' },
      null,
    );
    assert.equal(uploaded.status, 201);
    const image = imageOf(uploaded);

    assertErrorJson(await request(app).delete(`/api/images/${image.imageId}`), 401);

    const bobPrivate = await bobAgent.delete(`/api/images/${image.imageId}`);
    assertErrorJson(bobPrivate, 404);
    assert.deepEqual(bobPrivate.body, { error: 'Image not found' });

    const published = await aliceAgent
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const bobPublic = await bobAgent.delete(`/api/images/${image.imageId}`);
    assertErrorJson(bobPublic, 404);
    assert.deepEqual(bobPublic.body, { error: 'Image not found' });

    const missing = await aliceAgent.delete('/api/images/999999');
    assertErrorJson(missing, 404);
    assert.deepEqual(missing.body, { error: 'Image not found' });

    assertErrorJson(await aliceAgent.delete('/api/images/abc'), 404);
    assertErrorJson(await aliceAgent.delete('/api/images/2147483648'), 404);

    const remaining = imagesOf(await aliceAgent.get(`/api/projects/${project.projectId}/images`));
    assert.equal(remaining.length, 1, 'unauthorized deletes must not remove the image');
  });
});
