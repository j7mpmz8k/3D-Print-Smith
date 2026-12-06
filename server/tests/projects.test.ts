import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

// Response shapes from ARCHITECTURE.md section 8.
interface LatestVersion {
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

interface RemixOrigin {
  status: 'available' | 'deleted';
}

interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  visibility: string;
  ownerUserId: number;
  ownerUsername: string;
  isOwner: boolean;
  remixedFromVersionId: number | null;
  remixedFrom: RemixOrigin | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersion: LatestVersion;
}

interface ProjectSummary {
  projectId: number;
  title: string;
  visibility: string;
  latestVersionNumber: number;
  latestVersionId: number;
  hasThumbnail: boolean;
  updatedAt: string;
}

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
}

function summariesOf(response: request.Response): ProjectSummary[] {
  return response.body.projects as ProjectSummary[];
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

describe('projects API', () => {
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

  it('lists only the signed-in user projects, newest updated first', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');

    await createProject(aliceAgent, 'Alpha');
    await createProject(aliceAgent, 'Bravo');
    await createProject(bobAgent, 'Charlie');

    const aliceList = await aliceAgent.get('/api/projects');
    assert.equal(aliceList.status, 200);
    assert.deepEqual(Object.keys(aliceList.body), ['projects']);

    const aliceProjects = summariesOf(aliceList);
    assert.equal(aliceProjects.length, 2);
    assert.deepEqual(
      aliceProjects.map((project) => project.title),
      ['Bravo', 'Alpha'],
    );
    for (const project of aliceProjects) {
      assert.deepEqual(Object.keys(project).sort(), [
        'hasThumbnail',
        'latestVersionId',
        'latestVersionNumber',
        'projectId',
        'title',
        'updatedAt',
        'visibility',
      ]);
      assert.ok(project.projectId > 0);
      assert.equal(project.visibility, 'private');
      assert.equal(project.latestVersionNumber, 1);
      assert.ok(project.latestVersionId > 0);
      assert.equal(project.hasThumbnail, false);
      assertIsoTimestamp(project.updatedAt, 'project updatedAt');
    }

    const bobList = await bobAgent.get('/api/projects');
    assert.equal(bobList.status, 200);
    assert.deepEqual(
      summariesOf(bobList).map((project) => project.title),
      ['Charlie'],
    );
  });

  it('creates a project with a blank version 1 and starter code', async () => {
    const aliceAgent = await signUp(app, 'alice');

    const response = await aliceAgent.post('/api/projects').send({ title: '  Bracket  ' });
    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ['project']);

    const project = projectOf(response);
    assert.deepEqual(Object.keys(project).sort(), [
      'createdAt',
      'description',
      'isOwner',
      'latestVersion',
      'ownerUserId',
      'ownerUsername',
      'projectId',
      'publishedAt',
      'remixedFrom',
      'remixedFromVersionId',
      'title',
      'updatedAt',
      'visibility',
    ]);
    assert.ok(project.projectId > 0);
    assert.equal(project.title, 'Bracket', 'the title is trimmed before it is stored');
    assert.equal(project.description, '');
    assert.equal(project.visibility, 'private');
    assert.equal(project.isOwner, true);
    assert.equal(project.ownerUsername, 'alice');
    assert.ok(project.ownerUserId > 0);
    assert.equal(project.remixedFromVersionId, null);
    assert.equal(project.remixedFrom, null);
    assert.equal(project.publishedAt, null);
    assertIsoTimestamp(project.createdAt, 'project createdAt');
    assertIsoTimestamp(project.updatedAt, 'project updatedAt');

    assert.deepEqual(Object.keys(project.latestVersion).sort(), [
      'cadAssets',
      'createdAt',
      'hasThumbnail',
      'images',
      'parentVersionId',
      'prompt',
      'scadCode',
      'source',
      'versionId',
      'versionNumber',
    ]);
    assert.equal(project.latestVersion.versionNumber, 1);
    assert.equal(project.latestVersion.source, 'blank');
    assert.equal(project.latestVersion.parentVersionId, null);
    assert.equal(project.latestVersion.prompt, null);
    assert.equal(project.latestVersion.hasThumbnail, false);
    assert.deepEqual(project.latestVersion.images, []);
    assert.deepEqual(project.latestVersion.cadAssets, []);
    assert.ok(
      project.latestVersion.scadCode.includes('cube(10);'),
      `starter code should render something, got: ${project.latestVersion.scadCode}`,
    );

    const listed = await aliceAgent.get('/api/projects');
    assert.deepEqual(
      summariesOf(listed).map((summary) => summary.title),
      ['Bracket'],
    );
  });

  it('trims the title and rejects empty, over-long and non-string titles with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');

    const invalidPayloads = [
      { title: '' },
      { title: '   ' },
      { title: 'a'.repeat(101) },
      { title: 42 },
      { title: null },
      {},
    ];
    for (const payload of invalidPayloads) {
      const response = await aliceAgent.post('/api/projects').send(payload);
      assertErrorJson(response, 400);
    }

    const atLimit = await aliceAgent.post('/api/projects').send({ title: 'a'.repeat(100) });
    assert.equal(atLimit.status, 201);
    assert.equal(projectOf(atLimit).title, 'a'.repeat(100));
  });

  it('lets the owner read their own private project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Secret Sketch');

    const response = await aliceAgent.get(`/api/projects/${created.projectId}`);
    assert.equal(response.status, 200);
    const project = projectOf(response);
    assert.equal(project.projectId, created.projectId);
    assert.equal(project.title, 'Secret Sketch');
    assert.equal(project.visibility, 'private');
    assert.equal(project.isOwner, true);
    assert.equal(project.latestVersion.versionNumber, 1);
    assert.equal(project.latestVersion.scadCode, created.latestVersion.scadCode);
  });

  it('returns 404 for a private project requested by another user or anonymously', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const created = await createProject(aliceAgent, 'Secret Sketch');

    const asBob = await bobAgent.get(`/api/projects/${created.projectId}`);
    assertErrorJson(asBob, 404);
    assert.equal(asBob.body.error, 'Project not found');

    const anonymous = await request(app).get(`/api/projects/${created.projectId}`);
    assertErrorJson(anonymous, 404);
    assert.equal(anonymous.body.error, asBob.body.error);
  });

  it('shows a public project to other viewers with isOwner false', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const created = await createProject(aliceAgent, 'Open Source Stand');

    const published = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);

    const asBob = await bobAgent.get(`/api/projects/${created.projectId}`);
    assert.equal(asBob.status, 200);
    const bobView = projectOf(asBob);
    assert.equal(bobView.projectId, created.projectId);
    assert.equal(bobView.title, 'Open Source Stand');
    assert.equal(bobView.visibility, 'public');
    assert.equal(bobView.isOwner, false);
    assert.equal(bobView.ownerUsername, 'alice');
    assert.equal(bobView.latestVersion.versionNumber, 1);

    const anonymous = await request(app).get(`/api/projects/${created.projectId}`);
    assert.equal(anonymous.status, 200);
    const anonymousView = projectOf(anonymous);
    assert.equal(anonymousView.isOwner, false);
    assert.equal(anonymousView.visibility, 'public');

    const asOwner = await aliceAgent.get(`/api/projects/${created.projectId}`);
    assert.equal(asOwner.status, 200);
    assert.equal(projectOf(asOwner).isOwner, true);
  });

  it('patches title, description and visibility as the owner', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Draft');

    const renamed = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ title: '  Phone Stand v2  ' });
    assert.equal(renamed.status, 200);
    assert.equal(projectOf(renamed).title, 'Phone Stand v2');
    assert.equal(projectOf(renamed).description, '');
    assert.equal(projectOf(renamed).visibility, 'private');

    const described = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ description: '  A stand for phones  ' });
    assert.equal(described.status, 200);
    assert.equal(projectOf(described).description, 'A stand for phones');
    assert.equal(projectOf(described).title, 'Phone Stand v2');

    const shared = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(shared.status, 200);
    assert.equal(projectOf(shared).visibility, 'public');
    const publishedAt = projectOf(shared).publishedAt;
    if (publishedAt === null) {
      assert.fail('publishing a project must set publishedAt');
    }

    const hiddenAgain = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ visibility: 'private' });
    assert.equal(hiddenAgain.status, 200);
    assert.equal(projectOf(hiddenAgain).visibility, 'private');
    assert.equal(
      projectOf(hiddenAgain).publishedAt,
      publishedAt,
      'unpublishing keeps the original publishedAt timestamp',
    );

    const stored = await pool.query<{ title: string; description: string; visibility: string }>(
      'SELECT title, description, visibility FROM projects WHERE project_id = $1',
      [created.projectId],
    );
    assert.equal(stored.rows[0].title, 'Phone Stand v2');
    assert.equal(stored.rows[0].description, 'A stand for phones');
    assert.equal(stored.rows[0].visibility, 'private');
  });

  it('rejects patches with no updatable field or an invalid visibility with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Draft');

    const invalidPatches = [{}, { title: 42 }, { description: 42 }, { visibility: 'secret' }];
    for (const payload of invalidPatches) {
      const response = await aliceAgent.patch(`/api/projects/${created.projectId}`).send(payload);
      assertErrorJson(response, 400);
    }
  });

  it('sets publishedAt the first time the owner makes the project public', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Launch Day');
    assert.equal(created.publishedAt, null);

    const published = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(published.status, 200);
    const publishedAt = projectOf(published).publishedAt;
    if (publishedAt === null) {
      assert.fail('publishing a project must set publishedAt');
    }
    assertIsoTimestamp(publishedAt, 'publishedAt');

    const republished = await aliceAgent
      .patch(`/api/projects/${created.projectId}`)
      .send({ visibility: 'public' });
    assert.equal(republished.status, 200);
    assert.equal(
      projectOf(republished).publishedAt,
      publishedAt,
      're-publishing keeps the original publish timestamp',
    );
  });

  it('returns 404 when a non-owner patches a public project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const created = await createProject(aliceAgent, 'Community Box');
    await aliceAgent.patch(`/api/projects/${created.projectId}`).send({ visibility: 'public' });

    const invalidPatches = [
      { title: 'Hijacked' },
      { description: 'Not mine' },
      { visibility: 'private' },
    ];
    for (const payload of invalidPatches) {
      const response = await bobAgent.patch(`/api/projects/${created.projectId}`).send(payload);
      assertErrorJson(response, 404);
      assert.equal(response.body.error, 'Project not found');
    }

    const unchangedResponse = await aliceAgent.get(`/api/projects/${created.projectId}`);
    const unchanged = projectOf(unchangedResponse);
    assert.equal(unchanged.title, 'Community Box');
    assert.equal(unchanged.description, '');
    assert.equal(unchanged.visibility, 'public');
  });

  it('deletes a project as the owner and 404s afterwards', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Scratch');

    const deleted = await aliceAgent.delete(`/api/projects/${created.projectId}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    assertErrorJson(
      await aliceAgent.get(`/api/projects/${created.projectId}`),
      404,
    );
    const listed = await aliceAgent.get('/api/projects');
    assert.deepEqual(summariesOf(listed), []);
  });

  it('returns 404 when a non-owner deletes a project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const created = await createProject(aliceAgent, 'Keep Me');

    assertErrorJson(await bobAgent.delete(`/api/projects/${created.projectId}`), 404);

    const stillThere = projectOf(await aliceAgent.get(`/api/projects/${created.projectId}`));
    assert.equal(stillThere.title, 'Keep Me');
    assert.equal(stillThere.latestVersion.versionNumber, 1);
  });

  it('returns 404 for non-numeric and non-positive project ids', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const invalidProjectIds = ['abc', '0', '-2', '1.5'];

    for (const projectId of invalidProjectIds) {
      assertErrorJson(await aliceAgent.get(`/api/projects/${projectId}`), 404);
      assertErrorJson(
        await aliceAgent.patch(`/api/projects/${projectId}`).send({ title: 'Nope' }),
        404,
      );
      assertErrorJson(await aliceAgent.delete(`/api/projects/${projectId}`), 404);
    }
  });

  it('requires authentication for project writes', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const created = await createProject(aliceAgent, 'Locked');

    assertErrorJson(await request(app).post('/api/projects').send({ title: 'Anon' }), 401);
    assertErrorJson(await request(app).get('/api/projects'), 401);
    assertErrorJson(
      await request(app).patch(`/api/projects/${created.projectId}`).send({ title: 'Anon' }),
      401,
    );
    assertErrorJson(await request(app).delete(`/api/projects/${created.projectId}`), 401);

    const stillThere = projectOf(await aliceAgent.get(`/api/projects/${created.projectId}`));
    assert.equal(stillThere.title, 'Locked');
  });
});