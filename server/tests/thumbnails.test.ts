import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

// Response shapes from ARCHITECTURE.md sections 8 and 9.
interface ProjectDetail {
  projectId: number;
  latestVersion: { versionId: number };
}

interface ProjectSummary {
  projectId: number;
  hasThumbnail: boolean;
}

interface VersionSummary {
  versionId: number;
  versionNumber: number;
  hasThumbnail: boolean;
}

interface UploadFile {
  data: Buffer;
  filename: string;
  contentType: string;
}

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
}

function summariesOf(response: request.Response): ProjectSummary[] {
  return response.body.projects as ProjectSummary[];
}

function versionsOf(response: request.Response): VersionSummary[] {
  return response.body.versions as VersionSummary[];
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
// can spoof it. The route's file field is named "thumbnail".
async function uploadThumbnailFile(
  caller: request.Agent,
  projectId: number,
  versionId: number,
  file: UploadFile,
): Promise<request.Response> {
  return await caller
    .put(`/api/projects/${projectId}/versions/${versionId}/thumbnail`)
    .attach('thumbnail', file.data, {
      filename: file.filename,
      contentType: file.contentType,
    });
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

describe('thumbnails API', () => {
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

  it('rejects unauthenticated thumbnail uploads with 401', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Locked');
    const versionId = project.latestVersion.versionId;

    const anonymous = await request(app)
      .put(`/api/projects/${project.projectId}/versions/${versionId}/thumbnail`)
      .attach('thumbnail', buildPng(32, 32, 0), {
        filename: 'anon.png',
        contentType: 'image/png',
      });
    assertErrorJson(anonymous, 401);

    // The rejected anonymous upload must not have stored a thumbnail.
    assertErrorJson(await aliceAgent.get(`/api/versions/${versionId}/thumbnail`), 404);
  });

  it('returns 404 when a non-owner uploads to a private or public project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(aliceAgent, 'Secret Mold');
    const versionId = project.latestVersion.versionId;
    const png = buildPng(32, 32, 0);

    const onPrivate = await uploadThumbnailFile(bobAgent, project.projectId, versionId, {
      data: png,
      filename: 'bob.png',
      contentType: 'image/png',
    });
    assertErrorJson(onPrivate, 404);
    assert.equal(onPrivate.body.error, 'Project not found');

    const published = await aliceAgent
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const onPublic = await uploadThumbnailFile(bobAgent, project.projectId, versionId, {
      data: png,
      filename: 'bob.png',
      contentType: 'image/png',
    });
    assertErrorJson(onPublic, 404);
    assert.equal(onPublic.body.error, 'Project not found');

    assertErrorJson(await aliceAgent.get(`/api/versions/${versionId}/thumbnail`), 404);
  });

  it('returns 404 when the version belongs to another project or does not exist', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const first = await createProject(aliceAgent, 'First Mold');
    const second = await createProject(aliceAgent, 'Second Mold');
    const png = buildPng(32, 32, 0);

    const foreign = await uploadThumbnailFile(
      aliceAgent,
      first.projectId,
      second.latestVersion.versionId,
      { data: png, filename: 'cross.png', contentType: 'image/png' },
    );
    assertErrorJson(foreign, 404);
    assert.equal(foreign.body.error, 'Version not found');

    const missing = await uploadThumbnailFile(aliceAgent, first.projectId, 999999, {
      data: png,
      filename: 'missing.png',
      contentType: 'image/png',
    });
    assertErrorJson(missing, 404);
    assert.equal(missing.body.error, 'Version not found');

    const malformed = await aliceAgent
      .put(`/api/projects/${first.projectId}/versions/abc/thumbnail`)
      .attach('thumbnail', png, { filename: 'abc.png', contentType: 'image/png' });
    assertErrorJson(malformed, 404);
    assert.equal(malformed.body.error, 'Version not found');

    // Rejected uploads must not store thumbnails.
    assertErrorJson(
      await aliceAgent.get(`/api/versions/${first.latestVersion.versionId}/thumbnail`),
      404,
    );
  });

  it('rejects missing files, non-PNG uploads and oversized dimensions with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Guarded Mold');
    const versionId = project.latestVersion.versionId;

    const noFile = await aliceAgent
      .put(`/api/projects/${project.projectId}/versions/${versionId}/thumbnail`)
      .field('note', 'there is no file in this request');
    assertErrorJson(noFile, 400);

    const jpeg = {
      data: buildJpeg(240, 160),
      filename: 'sneaky.png',
      contentType: 'image/png',
    };
    // A real JPEG must be rejected even when the part claims image/png.
    assertErrorJson(
      await uploadThumbnailFile(aliceAgent, project.projectId, versionId, jpeg),
      400,
    );

    const plainText = {
      data: Buffer.from('This is plain text, not a PNG.', 'utf8'),
      filename: 'fake.png',
      contentType: 'image/png',
    };
    assertErrorJson(
      await uploadThumbnailFile(aliceAgent, project.projectId, versionId, plainText),
      400,
    );

    const tooWide = { data: buildPng(2049, 16, 0), filename: 'wide.png', contentType: 'image/png' };
    assertErrorJson(
      await uploadThumbnailFile(aliceAgent, project.projectId, versionId, tooWide),
      400,
    );

    const tooTall = { data: buildPng(16, 2049, 0), filename: 'tall.png', contentType: 'image/png' };
    assertErrorJson(
      await uploadThumbnailFile(aliceAgent, project.projectId, versionId, tooTall),
      400,
    );

    const versions = versionsOf(await aliceAgent.get(`/api/projects/${project.projectId}/versions`));
    assert.equal(versions[0].hasThumbnail, false, 'rejected uploads must not store thumbnails');
  });

  it('rejects thumbnails over 2 MB with 413', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Heavy Mold');
    const versionId = project.latestVersion.versionId;

    const oversized = {
      data: buildPng(8, 8, MAX_THUMBNAIL_BYTES),
      filename: 'huge.png',
      contentType: 'image/png',
    };
    assertErrorJson(
      await uploadThumbnailFile(aliceAgent, project.projectId, versionId, oversized),
      413,
    );

    const versions = versionsOf(await aliceAgent.get(`/api/projects/${project.projectId}/versions`));
    assert.equal(versions[0].hasThumbnail, false, 'the oversized upload must not be stored');
  });

  it('stores a valid PNG, flips hasThumbnail in the listings and serves raw bytes to the owner', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Lithophane Plate');
    const versionId = project.latestVersion.versionId;
    const png = buildPng(64, 48, 0);

    const uploaded = await uploadThumbnailFile(aliceAgent, project.projectId, versionId, {
      data: png,
      filename: 'thumb.png',
      contentType: 'image/png',
    });
    assert.equal(uploaded.status, 200);
    assert.deepEqual(uploaded.body, { ok: true, versionId, hasThumbnail: true });

    const listed = summariesOf(await aliceAgent.get('/api/projects'));
    assert.equal(listed.length, 1);
    assert.equal(listed[0].hasThumbnail, true, 'the project list must expose the new thumbnail');

    const versions = versionsOf(await aliceAgent.get(`/api/projects/${project.projectId}/versions`));
    assert.equal(versions.length, 1);
    assert.equal(versions[0].versionId, versionId);
    assert.equal(versions[0].hasThumbnail, true, 'the version list must expose the new thumbnail');

    const fetched = await aliceAgent.get(`/api/versions/${versionId}/thumbnail`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers['content-type'], 'image/png');
    assert.equal(fetched.headers['x-content-type-options'], 'nosniff');
    const fetchedBytes: Buffer = fetched.body;
    assert.ok(Buffer.isBuffer(fetchedBytes));
    assert.ok(fetchedBytes.equals(png), 'the served bytes must match the uploaded PNG');
  });

  it('returns 404 JSON before any thumbnail is uploaded and for invalid version ids', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Fresh Mold');
    const versionId = project.latestVersion.versionId;

    const notUploadedYet = await aliceAgent.get(`/api/versions/${versionId}/thumbnail`);
    assertErrorJson(notUploadedYet, 404);
    assert.equal(notUploadedYet.body.error, 'Thumbnail not found');

    const malformedVersionIds = ['abc', '0', '-2', '1.5', '2147483648'];
    for (const malformedVersionId of malformedVersionIds) {
      const response = await aliceAgent.get(`/api/versions/${malformedVersionId}/thumbnail`);
      assertErrorJson(response, 404);
      assert.equal(response.body.error, 'Version not found');
    }

    const unknownVersion = await aliceAgent.get('/api/versions/999999/thumbnail');
    assertErrorJson(unknownVersion, 404);
    assert.equal(unknownVersion.body.error, 'Thumbnail not found');
  });

  it('serves public thumbnails to anonymous and other users, and hides them again when unpublished', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(aliceAgent, 'Open Mold');
    const versionId = project.latestVersion.versionId;
    const png = buildPng(48, 48, 0);

    const uploaded = await uploadThumbnailFile(aliceAgent, project.projectId, versionId, {
      data: png,
      filename: 'thumb.png',
      contentType: 'image/png',
    });
    assert.equal(uploaded.status, 200);
    const thumbnailPath = `/api/versions/${versionId}/thumbnail`;

    const bobOnPrivate = await bobAgent.get(thumbnailPath);
    assertErrorJson(bobOnPrivate, 404);
    assert.equal(bobOnPrivate.body.error, 'Thumbnail not found');
    const anonymousOnPrivate = await request(app).get(thumbnailPath);
    assertErrorJson(anonymousOnPrivate, 404);
    assert.equal(anonymousOnPrivate.body.error, 'Thumbnail not found');

    const published = await aliceAgent
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const asBob = await bobAgent.get(thumbnailPath);
    assert.equal(asBob.status, 200);
    assert.equal(asBob.headers['content-type'], 'image/png');
    assert.equal(asBob.headers['x-content-type-options'], 'nosniff');
    const bobBytes: Buffer = asBob.body;
    assert.ok(bobBytes.equals(png), 'the served bytes must match the uploaded PNG');

    const anonymous = await request(app).get(thumbnailPath);
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.headers['content-type'], 'image/png');
    assert.equal(anonymous.headers['x-content-type-options'], 'nosniff');
    const anonymousBytes: Buffer = anonymous.body;
    assert.ok(anonymousBytes.equals(png), 'the served bytes must match the uploaded PNG');

    const unpublished = await aliceAgent
      .patch(`/api/projects/${project.projectId}`)
      .send({ visibility: 'private' });
    assert.equal(unpublished.status, 200);

    const anonymousAfterUnpublish = await request(app).get(thumbnailPath);
    assertErrorJson(anonymousAfterUnpublish, 404);
    assert.equal(anonymousAfterUnpublish.body.error, 'Thumbnail not found');
    assertErrorJson(await bobAgent.get(thumbnailPath), 404);
  });
});
