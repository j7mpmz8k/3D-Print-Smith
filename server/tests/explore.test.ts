import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

// Response shapes from ARCHITECTURE.md section 11.
interface ExploreProjectSummary {
  projectId: number;
  title: string;
  description: string;
  ownerUsername: string;
  latestVersionId: number;
  latestVersionNumber: number;
  hasThumbnail: boolean;
  remixCount: number;
  publishedAt: string | null;
  updatedAt: string;
}

interface ExploreResponse {
  projects: ExploreProjectSummary[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
}

interface ProjectDetail {
  projectId: number;
  latestVersion: VersionDetail;
}

interface UploadFile {
  data: Buffer;
  filename: string;
  contentType: string;
}

function exploreOf(response: request.Response): ExploreResponse {
  return response.body as ExploreResponse;
}

function entryOf(response: request.Response, projectId: number): ExploreProjectSummary {
  for (const project of exploreOf(response).projects) {
    if (project.projectId === projectId) {
      return project;
    }
  }
  assert.fail(`project ${projectId} is missing from the explore response`);
}

function titlesOf(result: ExploreResponse): string[] {
  return result.projects.map((project) => project.title).sort();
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

function assertIsoTimestamp(value: string, label: string): void {
  assert.equal(typeof value, 'string', `${label} should be an ISO string`);
  assert.ok(!Number.isNaN(Date.parse(value)), `${label} should parse as a date`);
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

async function saveManualVersion(
  agent: request.Agent,
  projectId: number,
  scadCode: string,
): Promise<VersionDetail> {
  const response = await agent
    .post(`/api/projects/${projectId}/versions`)
    .send({ scadCode, source: 'manual', prompt: null });
  assert.equal(response.status, 201);
  return versionOf(response);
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

async function searchExplore(app: Express, search: string): Promise<ExploreResponse> {
  const response = await request(app).get('/api/explore').query({ search });
  assert.equal(response.status, 200);
  return exploreOf(response);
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

describe('explore API', () => {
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

  it('lists only public projects newest published first with deterministic summary rows', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');

    const gamma = await createProject(aliceAgent, 'Gamma Stale');
    await publishProject(aliceAgent, gamma.projectId);

    const alpha = await createProject(aliceAgent, 'Alpha Tie');
    await publishProject(aliceAgent, alpha.projectId);

    const beta = await createProject(bobAgent, 'Beta Tie');
    await publishProject(bobAgent, beta.projectId);

    const delta = await createProject(aliceAgent, 'Delta Fresh');
    const deltaSecondVersion = await saveManualVersion(aliceAgent, delta.projectId, 'cube(20);');
    // The thumbnail lands on the latest version so the explore row reports it.
    await uploadThumbnailFile(aliceAgent, delta.projectId, deltaSecondVersion.versionId, {
      data: buildPng(32, 32, 0),
      filename: 'thumb.png',
      contentType: 'image/png',
    });
    await publishProject(aliceAgent, delta.projectId);

    // Private drafts must never appear, not even to their own owners here.
    await createProject(aliceAgent, 'Alice Private');
    await createProject(bobAgent, 'Bob Private');

    // Pin timestamps so the whole order is deterministic: the two tie projects
    // share one published_at (project_id DESC breaks the tie) and Gamma Stale
    // predates everything even though it is touched (updated) last below.
    await pool.query('UPDATE projects SET published_at = $1 WHERE project_id = $2', [
      new Date('2030-06-15T12:00:00Z'),
      alpha.projectId,
    ]);
    await pool.query('UPDATE projects SET published_at = $1 WHERE project_id = $2', [
      new Date('2030-06-15T12:00:00Z'),
      beta.projectId,
    ]);
    await pool.query('UPDATE projects SET published_at = $1 WHERE project_id = $2', [
      new Date('2020-01-01T00:00:00Z'),
      gamma.projectId,
    ]);
    const touched = await aliceAgent
      .patch(`/api/projects/${gamma.projectId}`)
      .send({ description: 'recently edited' });
    assert.equal(touched.status, 200);

    const response = await request(app).get('/api/explore');
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ['projects', 'page', 'pageSize', 'totalCount', 'totalPages']);
    assert.equal(exploreOf(response).page, 1);
    assert.equal(exploreOf(response).pageSize, 20);
    assert.equal(exploreOf(response).totalCount, 4);
    assert.equal(exploreOf(response).totalPages, 1);

    const projects = exploreOf(response).projects;
    assert.deepEqual(
      projects.map((project) => project.title),
      ['Beta Tie', 'Alpha Tie', 'Delta Fresh', 'Gamma Stale'],
      'private drafts are hidden and ordering is published_at DESC, project_id DESC',
    );

    for (const project of projects) {
      assert.deepEqual(Object.keys(project).sort(), [
        'description',
        'hasThumbnail',
        'latestVersionId',
        'latestVersionNumber',
        'ownerUsername',
        'projectId',
        'publishedAt',
        'remixCount',
        'title',
        'updatedAt',
      ]);
      assertIsoTimestamp(project.updatedAt, 'explore updatedAt');
      assert.equal(project.remixCount, 0);
    }

    const betaEntry = projects[0];
    assert.equal(betaEntry.ownerUsername, 'bob');
    assert.equal(betaEntry.publishedAt, '2030-06-15T12:00:00.000Z');
    assert.equal(betaEntry.hasThumbnail, false);
    assert.equal(betaEntry.latestVersionNumber, 1);
    assert.ok(betaEntry.latestVersionId > 0);
    assert.ok(betaEntry.projectId > 0);

    const deltaEntry = projects[2];
    assert.equal(deltaEntry.ownerUsername, 'alice');
    assert.equal(deltaEntry.latestVersionNumber, 2);
    assert.equal(deltaEntry.latestVersionId, deltaSecondVersion.versionId);
    assert.equal(deltaEntry.hasThumbnail, true);

    const gammaEntry = projects[3];
    assert.equal(gammaEntry.ownerUsername, 'alice');
    assert.equal(gammaEntry.publishedAt, '2020-01-01T00:00:00.000Z');
  });

  it('drops an unpublished project from explore immediately and restores it on republish', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const early = await createProject(aliceAgent, 'Early Bird');
    await publishProject(aliceAgent, early.projectId);
    const night = await createProject(aliceAgent, 'Night Owl');
    await publishProject(aliceAgent, night.projectId);

    const before = await request(app).get('/api/explore');
    assert.equal(before.status, 200);
    assert.deepEqual(titlesOf(exploreOf(before)), ['Early Bird', 'Night Owl']);
    const publishedAt = entryOf(before, night.projectId).publishedAt;
    if (publishedAt === null) {
      assert.fail('a published project must carry publishedAt');
    }
    assertIsoTimestamp(publishedAt, 'explore publishedAt');

    const unpublished = await aliceAgent
      .patch(`/api/projects/${night.projectId}`)
      .send({ visibility: 'private' });
    assert.equal(unpublished.status, 200);

    const after = await request(app).get('/api/explore');
    assert.equal(after.status, 200);
    assert.deepEqual(titlesOf(exploreOf(after)), ['Early Bird']);
    assert.equal(exploreOf(after).totalCount, 1);

    await publishProject(aliceAgent, night.projectId);

    const restored = await request(app).get('/api/explore');
    assert.equal(restored.status, 200);
    assert.deepEqual(titlesOf(exploreOf(restored)), ['Early Bird', 'Night Owl']);
    assert.equal(
      entryOf(restored, night.projectId).publishedAt,
      publishedAt,
      'republishing keeps the original publishedAt timestamp',
    );
  });

  it('searches titles case-insensitively while escaping LIKE wildcard characters', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const seededTitles = [
      'Wooden Lantern',
      'wooden shelf',
      'Maple Frame',
      'maple vase',
      '100% Wool',
      '31005 Shop',
      'a_b',
      'axb',
      'back\\slash',
    ];
    for (const title of seededTitles) {
      await publishProject(aliceAgent, (await createProject(aliceAgent, title)).projectId);
    }

    // The search matches titles only: this description contains "maple" but
    // its title must never surface for a maple search.
    const zebra = await createProject(aliceAgent, 'Zebra Case');
    const described = await aliceAgent
      .patch(`/api/projects/${zebra.projectId}`)
      .send({ description: 'maple inside' });
    assert.equal(described.status, 200);
    await publishProject(aliceAgent, zebra.projectId);

    assert.deepEqual(titlesOf(await searchExplore(app, 'woOden')), [
      'Wooden Lantern',
      'wooden shelf',
    ]);
    assert.deepEqual(titlesOf(await searchExplore(app, 'MAPLE')), [
      'Maple Frame',
      'maple vase',
    ]);

    // A literal '%' must not act as a wildcard: '31005 Shop' contains '100'
    // and would match an unescaped '%100%%' pattern.
    assert.deepEqual(titlesOf(await searchExplore(app, '100%')), ['100% Wool']);
    assert.deepEqual(titlesOf(await searchExplore(app, '%')), ['100% Wool']);

    // A literal '_' must not act as a single-char wildcard: 'axb' would match
    // an unescaped '%a_b%' pattern.
    assert.deepEqual(titlesOf(await searchExplore(app, 'a_b')), ['a_b']);
    assert.deepEqual(titlesOf(await searchExplore(app, '_')), ['a_b']);

    // A literal backslash must be escapable too (an unescaped one would make
    // Postgres reject the ILIKE pattern as an invalid escape sequence).
    assert.deepEqual(titlesOf(await searchExplore(app, '\\')), ['back\\slash']);
    assert.deepEqual(titlesOf(await searchExplore(app, 'back\\slash')), ['back\\slash']);

    const maple = await searchExplore(app, 'maple');
    assert.equal(maple.totalCount, 2, 'the description-only match must not be counted');
    assert.equal(maple.totalPages, 1);

    const blank = await searchExplore(app, '   ');
    assert.equal(blank.totalCount, 10, 'a whitespace-only search is trimmed to match all');

    const nothing = await searchExplore(app, 'zzz no such part');
    assert.deepEqual(nothing.projects, []);
    assert.equal(nothing.totalCount, 0);
    assert.equal(nothing.totalPages, 0);
  });

  it('paginates 20 per page with stable totals on and past the last page', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const createdTitles: string[] = [];
    for (const index of Array.from({ length: 25 }, (_, offset) => offset + 1)) {
      const title = `Paginated Part ${String(index).padStart(2, '0')}`;
      const project = await createProject(aliceAgent, title);
      await publishProject(aliceAgent, project.projectId);
      createdTitles.push(title);
    }
    const expectedNewestFirst = createdTitles.slice().reverse();

    const firstPage = await request(app).get('/api/explore');
    assert.equal(firstPage.status, 200);
    const first = exploreOf(firstPage);
    assert.equal(first.page, 1);
    assert.equal(first.pageSize, 20);
    assert.equal(first.totalCount, 25);
    assert.equal(first.totalPages, 2);
    assert.deepEqual(
      first.projects.map((project) => project.title),
      expectedNewestFirst.slice(0, 20),
    );

    const secondPage = await request(app).get('/api/explore').query({ page: '2' });
    assert.equal(secondPage.status, 200);
    const second = exploreOf(secondPage);
    assert.equal(second.page, 2);
    assert.equal(second.totalCount, 25);
    assert.equal(second.totalPages, 2);
    assert.deepEqual(
      second.projects.map((project) => project.title),
      expectedNewestFirst.slice(20),
    );

    const thirdPage = await request(app).get('/api/explore').query({ page: '3' });
    assert.equal(thirdPage.status, 200);
    const third = exploreOf(thirdPage);
    assert.deepEqual(third.projects, []);
    assert.equal(third.page, 3);
    assert.equal(third.totalCount, 25, 'totals stay stable past the last page');
    assert.equal(third.totalPages, 2);
  });

  it('rejects invalid page and search parameters with 400 JSON', async () => {
    const invalidPages = ['0', '-1', 'abc', '2147483648'];
    for (const page of invalidPages) {
      assertErrorJson(await request(app).get('/api/explore').query({ page }), 400);
    }

    assertErrorJson(
      await request(app).get('/api/explore').query({ search: 'a'.repeat(101) }),
      400,
    );
    assertErrorJson(
      await request(app).get('/api/explore').query({ search: 'bad\u0000byte' }),
      400,
    );
  });

  it('counts remix projects referencing any version of a public project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const carolAgent = await signUp(app, 'carol');

    const hub = await createProject(aliceAgent, 'Remix Hub');
    const hubSecondVersion = await saveManualVersion(aliceAgent, hub.projectId, 'cube(20);');
    await publishProject(aliceAgent, hub.projectId);

    const plain = await createProject(bobAgent, 'Plain Public');
    await publishProject(bobAgent, plain.projectId);

    const bobRemix = await bobAgent
      .post(`/api/projects/${hub.projectId}/remix`)
      .send({ versionId: hub.latestVersion.versionId });
    assert.equal(bobRemix.status, 201);

    const carolRemix = await carolAgent
      .post(`/api/projects/${hub.projectId}/remix`)
      .send({ versionId: hubSecondVersion.versionId });
    assert.equal(carolRemix.status, 201);

    const listing = await request(app).get('/api/explore');
    assert.equal(listing.status, 200);
    assert.equal(entryOf(listing, hub.projectId).remixCount, 2);
    assert.equal(entryOf(listing, plain.projectId).remixCount, 0);

    const removed = await bobAgent.delete(`/api/projects/${projectOf(bobRemix).projectId}`);
    assert.equal(removed.status, 200);

    const relisted = await request(app).get('/api/explore');
    assert.equal(relisted.status, 200);
    assert.equal(
      entryOf(relisted, hub.projectId).remixCount,
      1,
      'remixCount must reflect live remix projects',
    );
    assert.equal(entryOf(relisted, plain.projectId).remixCount, 0);
  });
});
