import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

// Response shapes from ARCHITECTURE.md section 11.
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

interface VersionSummary {
  versionId: number;
  versionNumber: number;
  source: string;
}

interface RemixOrigin {
  status: 'available' | 'deleted';
  projectId?: number;
  projectTitle?: string;
  ownerUsername?: string;
  versionId?: number;
  versionNumber?: number;
}

interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  visibility: string;
  isOwner: boolean;
  ownerUsername: string;
  publishedAt: string | null;
  remixedFromVersionId: number | null;
  remixedFrom: RemixOrigin | null;
  latestVersion: VersionDetail;
}

interface ImageMeta {
  imageId: number;
}

interface UploadFile {
  data: Buffer;
  filename: string;
  contentType: string;
}

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
}

function versionOf(response: request.Response): VersionDetail {
  return response.body.version as VersionDetail;
}

function versionsOf(response: request.Response): VersionSummary[] {
  return response.body.versions as VersionSummary[];
}

function imagesOf(response: request.Response): ImageMeta[] {
  return response.body.images as ImageMeta[];
}

function imageIdOf(response: request.Response): number {
  return (response.body.image as ImageMeta).imageId;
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

async function publishProject(agent: request.Agent, projectId: number): Promise<void> {
  const response = await agent
    .patch(`/api/projects/${projectId}`)
    .send({ visibility: 'public' });
  assert.equal(response.status, 200);
}

async function remixVersion(
  caller: request.Agent,
  projectId: number,
  versionId: number,
): Promise<request.Response> {
  return await caller.post(`/api/projects/${projectId}/remix`).send({ versionId });
}

async function saveVersion(
  agent: request.Agent,
  projectId: number,
  scadCode: string,
): Promise<VersionDetail> {
  const response = await agent
    .post(`/api/projects/${projectId}/versions`)
    .send({ scadCode, source: 'lithophane', prompt: null });
  assert.equal(response.status, 201);
  return versionOf(response);
}

async function uploadImage(
  caller: request.Agent,
  projectId: number,
  file: UploadFile,
): Promise<request.Response> {
  return await caller
    .post(`/api/projects/${projectId}/images`)
    .attach('file', file.data, {
      filename: file.filename,
      contentType: file.contentType,
    });
}

// Multipart upload helper: the route's file field is named "thumbnail".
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

describe('remix API', () => {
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

  it('requires authentication and only remixes public projects with an in-project versionId', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const hidden = await createProject(aliceAgent, 'Hidden Part');
    const open = await createProject(aliceAgent, 'Open Part');
    await publishProject(aliceAgent, open.projectId);
    const bobProject = await createProject(bobAgent, 'Bob Draft');

    const anonymous = await request(app)
      .post(`/api/projects/${open.projectId}/remix`)
      .send({ versionId: open.latestVersion.versionId });
    assertErrorJson(anonymous, 401);

    const asBob = await remixVersion(
      bobAgent,
      hidden.projectId,
      hidden.latestVersion.versionId,
    );
    assertErrorJson(asBob, 404);
    assert.equal(asBob.body.error, 'Project not found');

    // Even the owner is turned away: a remix source must be public, so the
    // existence of a private project is never confirmed by the remix route.
    const byOwner = await remixVersion(
      aliceAgent,
      hidden.projectId,
      hidden.latestVersion.versionId,
    );
    assertErrorJson(byOwner, 404);
    assert.equal(byOwner.body.error, 'Project not found');

    const missingProject = await remixVersion(bobAgent, 999999, 1);
    assertErrorJson(missingProject, 404);
    assert.equal(missingProject.body.error, 'Project not found');

    const foreignVersion = await remixVersion(
      bobAgent,
      open.projectId,
      bobProject.latestVersion.versionId,
    );
    assertErrorJson(foreignVersion, 404);
    assert.equal(foreignVersion.body.error, 'Version not found');

    const missingVersion = await remixVersion(bobAgent, open.projectId, 999999);
    assertErrorJson(missingVersion, 404);
    assert.equal(missingVersion.body.error, 'Version not found');
  });

  it('rejects missing or non-integer versionId payloads with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const source = await createProject(aliceAgent, 'Valid Target');
    await publishProject(aliceAgent, source.projectId);

    const invalidPayloads = [
      {},
      { versionId: '7' },
      { versionId: 0 },
      { versionId: -3 },
      { versionId: 1.5 },
      { versionId: 2147483648 },
    ];
    for (const payload of invalidPayloads) {
      const response = await aliceAgent
        .post(`/api/projects/${source.projectId}/remix`)
        .send(payload);
      assertErrorJson(response, 400);
    }
  });

  it('copies images, rewrites scad ids and the thumbnail into a private remix', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const source = await createProject(aliceAgent, 'Litho Source');
    const described = await aliceAgent
      .patch(`/api/projects/${source.projectId}`)
      .send({ description: 'A carved panel' });
    assert.equal(described.status, 200);

    const geoPng = buildPng(32, 32, 0);
    const refPng = buildPng(24, 24, 0);
    const geoUpload = await uploadImage(aliceAgent, source.projectId, {
      data: geoPng,
      filename: 'heightmap.png',
      contentType: 'image/png',
    });
    assert.equal(geoUpload.status, 201);
    const geoImageId = imageIdOf(geoUpload);
    const refUpload = await uploadImage(aliceAgent, source.projectId, {
      data: refPng,
      filename: 'moodboard.png',
      contentType: 'image/png',
    });
    assert.equal(refUpload.status, 201);
    const refImageId = imageIdOf(refUpload);

    const saved = await saveVersion(
      aliceAgent,
      source.projectId,
      `translate([0, 0, 1]) surface(file = "img_${geoImageId}.png", invert = true);\ncube(40);`,
    );
    const sourceVersionId = saved.versionId;
    // Version 1 is the project's blank starter, so the lithophane save is v2.
    assert.equal(saved.versionNumber, 2);

    // Only the AI generation route hands out 'reference' links, so this fixture
    // seeds one dual-role and one pure reference link directly (the same
    // approach as insertProjectImage in versions.test.ts).
    await pool.query(
      'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3), ($1, $4, $3)',
      [sourceVersionId, geoImageId, 'reference', refImageId],
    );

    const thumbPng = buildPng(48, 48, 0);
    const thumbUpload = await uploadThumbnailFile(
      aliceAgent,
      source.projectId,
      sourceVersionId,
      { data: thumbPng, filename: 'thumb.png', contentType: 'image/png' },
    );
    assert.equal(thumbUpload.status, 200);

    const sourceRead = await aliceAgent.get(
      `/api/projects/${source.projectId}/versions/${sourceVersionId}`,
    );
    assert.equal(sourceRead.status, 200);
    assert.deepEqual(versionOf(sourceRead).images, [
      { imageId: geoImageId, role: 'geometry' },
      { imageId: geoImageId, role: 'reference' },
      { imageId: refImageId, role: 'reference' },
    ]);

    await publishProject(aliceAgent, source.projectId);

    const remixResponse = await remixVersion(bobAgent, source.projectId, sourceVersionId);
    assert.equal(remixResponse.status, 201);
    assert.deepEqual(Object.keys(remixResponse.body), ['project']);
    const remix = projectOf(remixResponse);

    assert.equal(remix.title, 'Litho Source (Remix)');
    assert.equal(remix.description, 'A carved panel');
    assert.equal(remix.visibility, 'private');
    assert.equal(remix.isOwner, true);
    assert.equal(remix.ownerUsername, 'bob');
    assert.equal(remix.publishedAt, null);
    assert.equal(remix.remixedFromVersionId, sourceVersionId);
    assert.deepEqual(remix.remixedFrom, {
      status: 'available',
      projectId: source.projectId,
      projectTitle: 'Litho Source',
      ownerUsername: 'alice',
      versionId: sourceVersionId,
      versionNumber: 2,
    });

    const remixVersionId = remix.latestVersion.versionId;
    assert.equal(remix.latestVersion.versionNumber, 1);
    assert.equal(remix.latestVersion.source, 'remix');
    assert.equal(remix.latestVersion.parentVersionId, null);
    assert.equal(remix.latestVersion.prompt, null);
    assert.equal(remix.latestVersion.hasThumbnail, true);

    // Both linked images were copied under NEW ids and re-linked with their
    // roles, including the dual-role geometry/reference pair.
    const links = remix.latestVersion.images;
    assert.equal(links.length, 3);
    assert.equal(links[0].role, 'geometry');
    assert.equal(links[1].role, 'reference');
    assert.equal(links[2].role, 'reference');
    const remixGeoImageId = links[0].imageId;
    const remixRefImageId = links[2].imageId;
    assert.equal(links[1].imageId, remixGeoImageId, 'the dual-role image keeps both roles');
    assert.notEqual(remixGeoImageId, geoImageId);
    assert.notEqual(remixGeoImageId, refImageId);
    assert.notEqual(remixRefImageId, geoImageId);
    assert.notEqual(remixRefImageId, refImageId);
    assert.notEqual(remixGeoImageId, remixRefImageId);

    const rewritten = remix.latestVersion.scadCode;
    assert.ok(rewritten.includes(`img_${remixGeoImageId}.png`), 'scad ids are rewritten');
    assert.equal(rewritten.includes(`img_${geoImageId}.png`), false);
    assert.equal(rewritten.includes(`img_${refImageId}.png`), false);
    assert.ok(rewritten.includes('translate([0, 0, 1])'), 'non-image code is preserved');
    assert.ok(rewritten.includes('cube(40);'));

    const remixImageList = await bobAgent.get(`/api/projects/${remix.projectId}/images`);
    assert.equal(remixImageList.status, 200);
    const remixImageIds = imagesOf(remixImageList).map((image) => image.imageId);
    assert.equal(remixImageIds.length, 2);
    assert.ok(remixImageIds.includes(remixGeoImageId));
    assert.ok(remixImageIds.includes(remixRefImageId));

    const fetchedGeo = await bobAgent.get(`/api/images/${remixGeoImageId}`);
    assert.equal(fetchedGeo.status, 200);
    const geoBytes: Buffer = fetchedGeo.body;
    assert.ok(geoBytes.equals(geoPng), 'the copied geometry image serves identical bytes');
    const fetchedRef = await bobAgent.get(`/api/images/${remixRefImageId}`);
    assert.equal(fetchedRef.status, 200);
    const refBytes: Buffer = fetchedRef.body;
    assert.ok(refBytes.equals(refPng), 'the copied reference image serves identical bytes');

    const thumbnailFetch = await bobAgent.get(`/api/versions/${remixVersionId}/thumbnail`);
    assert.equal(thumbnailFetch.status, 200);
    assert.equal(thumbnailFetch.headers['content-type'], 'image/png');
    const thumbBytes: Buffer = thumbnailFetch.body;
    assert.ok(thumbBytes.equals(thumbPng), 'the remix serves a copy of the source thumbnail');

    const history = versionsOf(await bobAgent.get(`/api/projects/${remix.projectId}/versions`));
    assert.equal(history.length, 1, 'the remix starts from a single version');
    assert.equal(history[0].versionNumber, 1);
    assert.equal(history[0].source, 'remix');

    const sourceAfter = await aliceAgent.get(
      `/api/projects/${source.projectId}/versions/${sourceVersionId}`,
    );
    assert.equal(sourceAfter.status, 200);
    const sourceVersionAfter = versionOf(sourceAfter);
    assert.ok(sourceVersionAfter.scadCode.includes(`img_${geoImageId}.png`));
    assert.deepEqual(sourceVersionAfter.images, [
      { imageId: geoImageId, role: 'geometry' },
      { imageId: geoImageId, role: 'reference' },
      { imageId: refImageId, role: 'reference' },
    ]);
    const sourceImageFetch = await aliceAgent.get(`/api/images/${geoImageId}`);
    assert.equal(sourceImageFetch.status, 200);
    const sourceGeoBytes: Buffer = sourceImageFetch.body;
    assert.ok(sourceGeoBytes.equals(geoPng), 'the source images stay untouched');
  });

  it('keeps the remix and its copied assets readable when the original project is deleted', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const source = await createProject(aliceAgent, 'Doomed Original');

    const geoPng = buildPng(32, 32, 0);
    const geoUpload = await uploadImage(aliceAgent, source.projectId, {
      data: geoPng,
      filename: 'plate.png',
      contentType: 'image/png',
    });
    assert.equal(geoUpload.status, 201);
    const geoImageId = imageIdOf(geoUpload);

    const saved = await saveVersion(
      aliceAgent,
      source.projectId,
      `surface(file = "img_${geoImageId}.png", invert = true);`,
    );
    const sourceVersionId = saved.versionId;

    const thumbPng = buildPng(48, 48, 0);
    const thumbUpload = await uploadThumbnailFile(
      aliceAgent,
      source.projectId,
      sourceVersionId,
      { data: thumbPng, filename: 'thumb.png', contentType: 'image/png' },
    );
    assert.equal(thumbUpload.status, 200);

    await publishProject(aliceAgent, source.projectId);

    const remixResponse = await remixVersion(bobAgent, source.projectId, sourceVersionId);
    assert.equal(remixResponse.status, 201);
    const remix = projectOf(remixResponse);
    const remixVersionId = remix.latestVersion.versionId;
    assert.equal(remix.latestVersion.images.length, 1);
    const remixImageId = remix.latestVersion.images[0].imageId;

    const removed = await aliceAgent.delete(`/api/projects/${source.projectId}`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { ok: true });

    const after = await bobAgent.get(`/api/projects/${remix.projectId}`);
    assert.equal(after.status, 200);
    const survivor = projectOf(after);
    assert.equal(survivor.title, 'Doomed Original (Remix)');
    assert.equal(
      survivor.remixedFromVersionId,
      null,
      'deleting the source nulls remixed_from_version_id',
    );
    assert.deepEqual(survivor.remixedFrom, { status: 'deleted' });

    const history = versionsOf(await bobAgent.get(`/api/projects/${remix.projectId}/versions`));
    assert.equal(history.length, 1);

    const imageFetch = await bobAgent.get(`/api/images/${remixImageId}`);
    assert.equal(imageFetch.status, 200);
    const imageBytes: Buffer = imageFetch.body;
    assert.ok(imageBytes.equals(geoPng), 'the copied image survives the original delete');

    const thumbnailFetch = await bobAgent.get(`/api/versions/${remixVersionId}/thumbnail`);
    assert.equal(thumbnailFetch.status, 200);
    const thumbBytes: Buffer = thumbnailFetch.body;
    assert.ok(thumbBytes.equals(thumbPng), 'the copied thumbnail survives the original delete');

    assertErrorJson(await aliceAgent.get(`/api/projects/${source.projectId}`), 404);

    const exploreAfter = await request(app).get('/api/explore');
    assert.equal(exploreAfter.status, 200);
    assert.deepEqual(exploreAfter.body.projects, [], 'the deleted original leaves explore');
  });

  it('reports an unpublished original as deleted except to its own owner', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const carolAgent = await signUp(app, 'carol');
    const source = await createProject(aliceAgent, 'Flashy Lamp');
    await publishProject(aliceAgent, source.projectId);
    const sourceVersionId = source.latestVersion.versionId;

    const remixResponse = await remixVersion(bobAgent, source.projectId, sourceVersionId);
    assert.equal(remixResponse.status, 201);
    const remix = projectOf(remixResponse);

    const availableOrigin = {
      status: 'available',
      projectId: source.projectId,
      projectTitle: 'Flashy Lamp',
      ownerUsername: 'alice',
      versionId: sourceVersionId,
      versionNumber: 1,
    };
    const before = await bobAgent.get(`/api/projects/${remix.projectId}`);
    assert.deepEqual(projectOf(before).remixedFrom, availableOrigin);

    const hidden = await aliceAgent
      .patch(`/api/projects/${source.projectId}`)
      .send({ visibility: 'private' });
    assert.equal(hidden.status, 200);

    const after = await bobAgent.get(`/api/projects/${remix.projectId}`);
    assert.equal(after.status, 200);
    const hiddenView = projectOf(after);
    assert.equal(
      hiddenView.remixedFromVersionId,
      null,
      'unpublished originals must not leak their versionId to non-owners',
    );
    assert.deepEqual(
      hiddenView.remixedFrom,
      { status: 'deleted' },
      'non-owners must not see the unpublished title',
    );

    // The remix owner publishes their remix: the original owner still sees the
    // available attribution (they may read their own private title), while
    // everybody else keeps seeing only the deleted placeholder.
    const shared = await bobAgent
      .patch(`/api/projects/${remix.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(shared.status, 200);

    const ownerView = projectOf(await aliceAgent.get(`/api/projects/${remix.projectId}`));
    assert.deepEqual(ownerView.remixedFrom, availableOrigin);

    const carolView = projectOf(await carolAgent.get(`/api/projects/${remix.projectId}`));
    assert.deepEqual(carolView.remixedFrom, { status: 'deleted' });

    const anonymousView = projectOf(
      await request(app).get(`/api/projects/${remix.projectId}`),
    );
    assert.deepEqual(anonymousView.remixedFrom, { status: 'deleted' });
  });
});
