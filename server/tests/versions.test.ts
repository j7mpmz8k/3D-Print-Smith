import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

// Response shapes from ARCHITECTURE.md section 8.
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
  createdAt: string;
  scadCode: string;
  images: VersionImageLink[];
}

interface VersionSummary {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: string;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
}

interface ProjectDetail {
  projectId: number;
  latestVersion: VersionDetail;
}

function versionOf(response: request.Response): VersionDetail {
  return response.body.version as VersionDetail;
}

function versionsOf(response: request.Response): VersionSummary[] {
  return response.body.versions as VersionSummary[];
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

// The image upload endpoint lands in Milestone 3, so geometry-link tests seed
// the image row directly instead of going through a route that does not exist yet.
async function insertProjectImage(pool: Pool, projectId: number): Promise<number> {
  const inserted = await pool.query<{ image_id: number }>(
    `INSERT INTO images (project_id, original_filename, mime_type, width, height, data)
     VALUES ($1, 'photo.png', 'image/png', 32, 32, $2)
     RETURNING image_id`,
    [projectId, Buffer.from([1, 2, 3])],
  );
  return Number(inserted.rows[0].image_id);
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

describe('versions API', () => {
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

  it('lists a project versions newest first without scad code', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Timeline');
    const first = project.latestVersion;

    const second = await saveManualVersion(aliceAgent, project.projectId, 'cube(20);');
    const third = await saveManualVersion(aliceAgent, project.projectId, 'cube(30);');

    const response = await aliceAgent.get(`/api/projects/${project.projectId}/versions`);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ['versions']);

    const versions = versionsOf(response);
    assert.equal(versions.length, 3);
    assert.deepEqual(
      versions.map((version) => version.versionNumber),
      [3, 2, 1],
    );
    assert.deepEqual(
      versions.map((version) => version.versionId),
      [third.versionId, second.versionId, first.versionId],
    );
    for (const version of versions) {
      assert.deepEqual(Object.keys(version).sort(), [
        'createdAt',
        'hasThumbnail',
        'parentVersionId',
        'prompt',
        'source',
        'versionId',
        'versionNumber',
      ]);
      assert.equal('scadCode' in version, false, 'the list must not carry scad code');
      assert.equal(version.hasThumbnail, false);
      assert.equal(version.prompt, null);
      assert.ok(!Number.isNaN(Date.parse(version.createdAt)));
    }
    assert.equal(versions[0].parentVersionId, second.versionId);
    assert.equal(versions[1].parentVersionId, first.versionId);
    assert.equal(versions[2].parentVersionId, null);
    assert.equal(versions[0].source, 'manual');
    assert.equal(versions[2].source, 'blank');
  });

  it('returns a single version with its scad code and image links', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Detail');
    const imageId = await insertProjectImage(pool, project.projectId);

    const saved = await saveManualVersion(
      aliceAgent,
      project.projectId,
      `surface(file = "img_${imageId}.png", invert = true);\ncube(10);`,
    );
    assert.deepEqual(saved.images, [{ imageId, role: 'geometry' }]);

    const response = await aliceAgent.get(
      `/api/projects/${project.projectId}/versions/${saved.versionId}`,
    );
    assert.equal(response.status, 200);
    const version = versionOf(response);
    assert.equal(version.versionId, saved.versionId);
    assert.equal(version.versionNumber, 2);
    assert.equal(version.source, 'manual');
    assert.equal(version.parentVersionId, project.latestVersion.versionId);
    assert.equal(version.scadCode, saved.scadCode);
    assert.ok(version.scadCode.includes(`img_${imageId}.png`));
    assert.deepEqual(version.images, [{ imageId, role: 'geometry' }]);
    assert.ok(!Number.isNaN(Date.parse(version.createdAt)));
  });

  it('returns 404 for a version that belongs to another project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const aliceProject = await createProject(aliceAgent, 'Mine');
    const bobProject = await createProject(bobAgent, 'Theirs');
    const bobVersion = bobProject.latestVersion;

    const foreignVersionPath =
      `/api/projects/${aliceProject.projectId}/versions/${bobVersion.versionId}`;
    assertErrorJson(await aliceAgent.get(foreignVersionPath), 404);
    assertErrorJson(await aliceAgent.post(`${foreignVersionPath}/restore`), 404);

    const aliceVersions = versionsOf(
      await aliceAgent.get(`/api/projects/${aliceProject.projectId}/versions`),
    );
    assert.equal(aliceVersions.length, 1);
    assert.equal(aliceVersions[0].versionId, aliceProject.latestVersion.versionId);
  });

  it('increments the version number and links each save to the previous latest', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Chain');
    const starter = project.latestVersion;
    assert.equal(starter.versionNumber, 1);
    assert.equal(starter.parentVersionId, null);

    const second = await saveManualVersion(aliceAgent, project.projectId, 'cube(20);');
    assert.equal(second.versionNumber, 2);
    assert.equal(second.parentVersionId, starter.versionId);
    assert.equal(second.source, 'manual');

    const third = await saveManualVersion(aliceAgent, project.projectId, 'cube(30);');
    assert.equal(third.versionNumber, 3);
    assert.equal(third.parentVersionId, second.versionId);

    const fourth = await saveManualVersion(aliceAgent, project.projectId, 'sphere(10);');
    assert.equal(fourth.versionNumber, 4);
    assert.equal(fourth.parentVersionId, third.versionId);

    const stored = await pool.query<{ version_number: number; parent_version_id: number | null }>(
      'SELECT version_number, parent_version_id FROM versions WHERE version_id = $1',
      [fourth.versionId],
    );
    assert.equal(Number(stored.rows[0].version_number), 4);
    assert.equal(Number(stored.rows[0].parent_version_id), third.versionId);

    const detail = projectOf(await aliceAgent.get(`/api/projects/${project.projectId}`));
    assert.equal(detail.latestVersion.versionId, fourth.versionId);
    assert.equal(detail.latestVersion.scadCode, 'sphere(10);');
  });

  it('stores a trimmed prompt on the version it was saved with', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Prompted');

    const response = await aliceAgent
      .post(`/api/projects/${project.projectId}/versions`)
      .send({ scadCode: 'cube(5);', source: 'manual', prompt: '  a small cube  ' });
    assert.equal(response.status, 201);
    assert.equal(versionOf(response).prompt, 'a small cube');

    const blankPrompt = await aliceAgent
      .post(`/api/projects/${project.projectId}/versions`)
      .send({ scadCode: 'cube(6);', source: 'lithophane', prompt: '   ' });
    assert.equal(blankPrompt.status, 201);
    assert.equal(versionOf(blankPrompt).prompt, null);
    assert.equal(versionOf(blankPrompt).source, 'lithophane');
  });

  it('rejects sources and payloads the client may not save with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Guarded');

    const invalidBodies = [
      { scadCode: 'cube(1);', source: 'ai', prompt: null },
      { scadCode: 'cube(1);', source: 'restore', prompt: null },
      { scadCode: 'cube(1);', source: 'blank', prompt: null },
      { scadCode: 'cube(1);', source: 'remix', prompt: null },
      { scadCode: 'cube(1);', source: 'junk', prompt: null },
      { scadCode: 'cube(1);', prompt: null },
      { scadCode: 'cube(1);', source: 42, prompt: null },
      { source: 'manual', prompt: null },
      { scadCode: 42, source: 'manual', prompt: null },
      { scadCode: 'cube(1);', source: 'manual', prompt: 42 },
    ];
    for (const body of invalidBodies) {
      const response = await aliceAgent
        .post(`/api/projects/${project.projectId}/versions`)
        .send(body);
      assertErrorJson(response, 400);
    }

    const versions = versionsOf(
      await aliceAgent.get(`/api/projects/${project.projectId}/versions`),
    );
    assert.equal(versions.length, 1, 'rejected saves must not create versions');
  });

  it('restores a past version as a new latest version', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Restore Me');
    const starter = project.latestVersion;
    await saveManualVersion(aliceAgent, project.projectId, 'cube(20);');

    const response = await aliceAgent.post(
      `/api/projects/${project.projectId}/versions/${starter.versionId}/restore`,
    );
    assert.equal(response.status, 201);
    const restored = versionOf(response);
    assert.equal(restored.versionNumber, 3);
    assert.equal(restored.source, 'restore');
    assert.equal(restored.parentVersionId, starter.versionId);
    assert.equal(restored.scadCode, starter.scadCode);
    assert.equal(restored.prompt, null);

    const versions = versionsOf(await aliceAgent.get(`/api/projects/${project.projectId}/versions`));
    assert.equal(versions.length, 3);
    assert.equal(versions[0].versionId, restored.versionId);
    assert.equal(versions[0].source, 'restore');

    const detail = projectOf(await aliceAgent.get(`/api/projects/${project.projectId}`));
    assert.equal(detail.latestVersion.versionId, restored.versionId);
    assert.equal(detail.latestVersion.source, 'restore');

    const starterStillReadable = versionOf(
      await aliceAgent.get(`/api/projects/${project.projectId}/versions/${starter.versionId}`),
    );
    assert.equal(starterStillReadable.scadCode, starter.scadCode);
    assert.equal(starterStillReadable.versionNumber, 1);
  });

  it('returns 404 when a non-owner saves or restores on a public project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(bobAgent, 'Public Repo');
    await bobAgent.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });

    const starter = project.latestVersion;
    assertErrorJson(
      await aliceAgent
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'cube(99);', source: 'manual', prompt: null }),
      404,
    );
    assertErrorJson(
      await aliceAgent.post(
        `/api/projects/${project.projectId}/versions/${starter.versionId}/restore`,
      ),
      404,
    );

    const versions = versionsOf(await bobAgent.get(`/api/projects/${project.projectId}/versions`));
    assert.equal(versions.length, 1);
    assert.equal(versions[0].versionNumber, 1);
  });

  it('hides versions of a private project from other users and anonymous viewers', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(bobAgent, 'Private Draft');
    const starter = project.latestVersion;

    assertErrorJson(
      await aliceAgent.get(`/api/projects/${project.projectId}/versions`),
      404,
    );
    assertErrorJson(
      await aliceAgent.get(`/api/projects/${project.projectId}/versions/${starter.versionId}`),
      404,
    );
    assertErrorJson(
      await request(app).get(`/api/projects/${project.projectId}/versions`),
      404,
    );
  });

  it('rejects code that references an image outside the project with 400', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const bobAgent = await signUp(app, 'bob');
    const aliceProject = await createProject(aliceAgent, 'Mine');
    const bobProject = await createProject(bobAgent, 'Theirs');
    const foreignImageId = await insertProjectImage(pool, bobProject.projectId);

    const response = await aliceAgent
      .post(`/api/projects/${aliceProject.projectId}/versions`)
      .send({
        scadCode: `surface(file = "img_${foreignImageId}.png", invert = true);`,
        source: 'manual',
        prompt: null,
      });
    assertErrorJson(response, 400);

    const missingImage = await aliceAgent
      .post(`/api/projects/${aliceProject.projectId}/versions`)
      .send({ scadCode: 'surface(file = "img_999.png");', source: 'manual', prompt: null });
    assertErrorJson(missingImage, 400);

    const versions = versionsOf(
      await aliceAgent.get(`/api/projects/${aliceProject.projectId}/versions`),
    );
    assert.equal(versions.length, 1, 'rejected code must not create a version');
  });

  it('requires authentication to save or restore a version', async () => {
    const bobAgent = await signUp(app, 'bob');
    const project = await createProject(bobAgent, 'Public Repo');
    await bobAgent.patch(`/api/projects/${project.projectId}`).send({ visibility: 'public' });
    const starter = project.latestVersion;

    assertErrorJson(
      await request(app)
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'cube(9);', source: 'manual', prompt: null }),
      401,
    );
    assertErrorJson(
      await request(app).post(
        `/api/projects/${project.projectId}/versions/${starter.versionId}/restore`,
      ),
      401,
    );
  });

  it('cascades versions, images and image links when the owner deletes the project', async () => {
    const aliceAgent = await signUp(app, 'alice');
    const project = await createProject(aliceAgent, 'Disposable');
    const imageId = await insertProjectImage(pool, project.projectId);
    const linked = await saveManualVersion(
      aliceAgent,
      project.projectId,
      `surface(file = "img_${imageId}.png");`,
    );
    assert.deepEqual(linked.images, [{ imageId, role: 'geometry' }]);

    const deleted = await aliceAgent.delete(`/api/projects/${project.projectId}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    assert.equal(
      await countRowsWhere(pool, 'versions', 'project_id', project.projectId),
      0,
    );
    assert.equal(await countRowsWhere(pool, 'images', 'project_id', project.projectId), 0);
    assert.equal(
      await countRowsWhere(pool, 'version_images', 'version_id', linked.versionId),
      0,
    );
    assertErrorJson(
      await aliceAgent.get(`/api/projects/${project.projectId}/versions`),
      404,
    );
  });
});