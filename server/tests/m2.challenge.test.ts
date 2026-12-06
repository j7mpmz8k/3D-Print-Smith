import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { ScadParser } from '../services/scadParser';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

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
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersion: LatestVersion;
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

function assertErrorJson(response: request.Response, expectedStatus: number): void {
  assert.equal(response.status, expectedStatus, `expected HTTP ${expectedStatus}, got ${response.status}: ${response.text}`);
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

async function insertProjectImage(pool: Pool, projectId: number): Promise<number> {
  const inserted = await pool.query<{ image_id: number }>(
    `INSERT INTO images (project_id, original_filename, mime_type, width, height, data)
     VALUES ($1, 'photo.png', 'image/png', 32, 32, $2)
     RETURNING image_id`,
    [projectId, Buffer.from([137, 80, 78, 71])],
  );
  return Number(inserted.rows[0].image_id);
}

describe('Milestone 2 adversarial challenge', () => {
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

  describe('Known leads and input validation probes', () => {
    it('BUG probe: PATCH /api/projects/:projectId rejects empty, whitespace, and >100-char titles with 400', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Valid Title');

      const invalidTitles = ['', '   ', '\t\n ', 'a'.repeat(101)];
      for (const title of invalidTitles) {
        const response = await alice
          .patch(`/api/projects/${project.projectId}`)
          .send({ title });
        assertErrorJson(response, 400);
      }

      const reloaded = await alice.get(`/api/projects/${project.projectId}`);
      assert.equal(reloaded.status, 200);
      assert.equal((reloaded.body.project as ProjectDetail).title, 'Valid Title');
    });

    it('BUG probe: out-of-range integer IDs (> 2147483647) and scientific notation return 404, not 500', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Bounds Check');

      const badIds = ['2147483648', '99999999999', '1e21', '1e2', '0x10'];
      for (const badId of badIds) {
        assertErrorJson(await alice.get(`/api/projects/${badId}`), 404);
        assertErrorJson(
          await alice.patch(`/api/projects/${badId}`).send({ title: 'Updated' }),
          404,
        );
        assertErrorJson(await alice.delete(`/api/projects/${badId}`), 404);
        assertErrorJson(await alice.get(`/api/projects/${badId}/versions`), 404);
        assertErrorJson(
          await alice
            .post(`/api/projects/${badId}/versions`)
            .send({ scadCode: 'cube(1);', source: 'manual', prompt: null }),
          404,
        );
        assertErrorJson(
          await alice.get(`/api/projects/${project.projectId}/versions/${badId}`),
          404,
        );
        assertErrorJson(
          await alice.post(`/api/projects/${project.projectId}/versions/${badId}/restore`),
          404,
        );
      }
    });

    it('BUG probe: ScadParser ignores substring matches like myimg_3.png and invalid img_0.png', () => {
      const parser = new ScadParser();
      const trickyCode = [
        'surface(file = "myimg_3.png");',
        'surface(file = "img_0.png");',
        'surface(file = "img_7.png_backup");',
      ].join('\n');

      assert.deepEqual(parser.extractGeometryImageIds(trickyCode), []);

      const idMap = new Map<number, number>([
        [3, 99],
        [0, 88],
        [7, 77],
      ]);
      assert.equal(parser.rewriteImageIds(trickyCode, idMap), trickyCode);
    });

    it('BUG probe: NUL bytes in title, description, scadCode, or prompt return 400, never 500', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Clean Project');

      const createWithNul = await alice
        .post('/api/projects')
        .send({ title: 'Bad\u0000Title' });
      assertErrorJson(createWithNul, 400);

      const patchTitleWithNul = await alice
        .patch(`/api/projects/${project.projectId}`)
        .send({ title: 'Bad\u0000Title' });
      assertErrorJson(patchTitleWithNul, 400);

      const patchDescWithNul = await alice
        .patch(`/api/projects/${project.projectId}`)
        .send({ description: 'Bad\u0000Description' });
      assertErrorJson(patchDescWithNul, 400);

      const versionCodeWithNul = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'cube(10);\u0000', source: 'manual', prompt: null });
      assertErrorJson(versionCodeWithNul, 400);

      const versionPromptWithNul = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'cube(10);', source: 'manual', prompt: 'make\u0000box' });
      assertErrorJson(versionPromptWithNul, 400);
    });

    it('rejects JSON array request bodies with 400 instead of 500', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Array Guard');

      assertErrorJson(await alice.post('/api/projects').send([]), 400);
      assertErrorJson(await alice.patch(`/api/projects/${project.projectId}`).send([]), 400);
      assertErrorJson(
        await alice.post(`/api/projects/${project.projectId}/versions`).send([]),
        400,
      );
    });
  });

  describe('Security, ownership, and privacy', () => {
    it('returns uniform 404 (never 403) across all endpoints for a private project', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const privateProject = await createProject(alice, 'Top Secret');
      const versionId = privateProject.latestVersion.versionId;

      const missingRes = await bob.get('/api/projects/999999');
      assertErrorJson(missingRes, 404);
      const expectedError = missingRes.body.error as string;

      // Another logged-in user must see identical 404 across all 7 endpoints.
      const bobGetProject = await bob.get(`/api/projects/${privateProject.projectId}`);
      assertErrorJson(bobGetProject, 404);
      assert.equal(bobGetProject.body.error, expectedError);

      assertErrorJson(
        await bob.patch(`/api/projects/${privateProject.projectId}`).send({ title: 'Stolen' }),
        404,
      );
      assertErrorJson(await bob.delete(`/api/projects/${privateProject.projectId}`), 404);
      assertErrorJson(await bob.get(`/api/projects/${privateProject.projectId}/versions`), 404);
      assertErrorJson(
        await bob.get(`/api/projects/${privateProject.projectId}/versions/${versionId}`),
        404,
      );
      assertErrorJson(
        await bob
          .post(`/api/projects/${privateProject.projectId}/versions`)
          .send({ scadCode: 'cube(5);', source: 'manual', prompt: null }),
        404,
      );
      assertErrorJson(
        await bob.post(`/api/projects/${privateProject.projectId}/versions/${versionId}/restore`),
        404,
      );

      // Anonymous viewer must get 404 on reads and 401 on auth-required writes.
      const anonGetProject = await request(app).get(`/api/projects/${privateProject.projectId}`);
      assertErrorJson(anonGetProject, 404);
      assert.equal(anonGetProject.body.error, expectedError);
      assertErrorJson(
        await request(app).get(`/api/projects/${privateProject.projectId}/versions`),
        404,
      );
      assertErrorJson(
        await request(app).get(`/api/projects/${privateProject.projectId}/versions/${versionId}`),
        404,
      );
      assertErrorJson(
        await request(app)
          .patch(`/api/projects/${privateProject.projectId}`)
          .send({ title: 'Anon' }),
        401,
      );
      assertErrorJson(
        await request(app).delete(`/api/projects/${privateProject.projectId}`),
        401,
      );
      assertErrorJson(
        await request(app)
          .post(`/api/projects/${privateProject.projectId}/versions`)
          .send({ scadCode: 'cube(5);', source: 'manual', prompt: null }),
        401,
      );
      assertErrorJson(
        await request(app).post(
          `/api/projects/${privateProject.projectId}/versions/${versionId}/restore`,
        ),
        401,
      );
    });

    it('returns 404 when a non-owner attempts to patch, delete, save, or restore a public project', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const project = await createProject(alice, 'Public Model');
      const pubRes = await alice
        .patch(`/api/projects/${project.projectId}`)
        .send({ visibility: 'public' });
      assert.equal(pubRes.status, 200);
      const v1Id = project.latestVersion.versionId;

      assertErrorJson(
        await bob.patch(`/api/projects/${project.projectId}`).send({ title: 'Hijacked' }),
        404,
      );
      assertErrorJson(await bob.delete(`/api/projects/${project.projectId}`), 404);
      assertErrorJson(
        await bob
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(99);', source: 'manual', prompt: null }),
        404,
      );
      assertErrorJson(
        await bob.post(`/api/projects/${project.projectId}/versions/${v1Id}/restore`),
        404,
      );

      // Verify state is completely untouched.
      const check = await alice.get(`/api/projects/${project.projectId}`);
      assert.equal(check.status, 200);
      assert.equal((check.body.project as ProjectDetail).title, 'Public Model');
      const versionsRes = await alice.get(`/api/projects/${project.projectId}/versions`);
      assert.equal((versionsRes.body.versions as VersionSummary[]).length, 1);
    });

    it('rejects cross-project image references even when the foreign project is public', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const aliceProject = await createProject(alice, 'Alice Project');
      const bobPublicProject = await createProject(bob, 'Bob Public');
      await bob.patch(`/api/projects/${bobPublicProject.projectId}`).send({ visibility: 'public' });
      const foreignImageId = await insertProjectImage(pool, bobPublicProject.projectId);

      const response = await alice
        .post(`/api/projects/${aliceProject.projectId}/versions`)
        .send({
          scadCode: `surface(file = "img_${foreignImageId}.png", invert = true);`,
          source: 'lithophane',
          prompt: null,
        });
      assertErrorJson(response, 400);

      const versionsRes = await alice.get(`/api/projects/${aliceProject.projectId}/versions`);
      assert.equal((versionsRes.body.versions as VersionSummary[]).length, 1);
    });
  });

  describe('Versioning integrity', () => {
    it('BUG probe: concurrent version saves on the same project do not 500 on version_number uniqueness', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Concurrent Saves');

      const saves = [11, 22, 33, 44, 55, 66].map((size) =>
        alice
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: `cube(${size});`, source: 'manual', prompt: null }),
      );
      const responses = await Promise.all(saves);

      const numbers: number[] = [];
      for (const response of responses) {
        assert.notEqual(response.status, 500, `concurrent save returned 500: ${response.text}`);
        assert.equal(response.status, 201);
        numbers.push((response.body.version as LatestVersion).versionNumber);
      }
      numbers.sort((a, b) => a - b);
      assert.deepEqual(numbers, [2, 3, 4, 5, 6, 7]);
    });

    it('version list never includes scadCode or thumbnail bytes even when thumbnail_png is present', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'No Heavy Bytes');
      const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      await pool.query('UPDATE versions SET thumbnail_png = $1 WHERE version_id = $2', [
        fakePng,
        project.latestVersion.versionId,
      ]);

      const response = await alice.get(`/api/projects/${project.projectId}/versions`);
      assert.equal(response.status, 200);
      const versions = response.body.versions as VersionSummary[];
      assert.equal(versions.length, 1);
      assert.equal(versions[0].hasThumbnail, true);
      assert.deepEqual(Object.keys(versions[0]).sort(), [
        'createdAt',
        'hasThumbnail',
        'parentVersionId',
        'prompt',
        'source',
        'versionId',
        'versionNumber',
      ]);
      assert.equal('scadCode' in versions[0], false);
      assert.equal('thumbnailPng' in versions[0], false);
      assert.equal('thumbnail_png' in versions[0], false);
    });

    it('restoring an older version preserves its scadCode, geometry links, and sets parentVersionId to restored version', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Restore Chain');
      const imageId = await insertProjectImage(pool, project.projectId);

      const v2Res = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({
          scadCode: `surface(file = "img_${imageId}.png");`,
          source: 'lithophane',
          prompt: null,
        });
      assert.equal(v2Res.status, 201);
      const v2 = v2Res.body.version as LatestVersion;

      const v3Res = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'sphere(15);', source: 'manual', prompt: 'replace' });
      assert.equal(v3Res.status, 201);

      const restoreRes = await alice.post(
        `/api/projects/${project.projectId}/versions/${v2.versionId}/restore`,
      );
      assert.equal(restoreRes.status, 201);
      const v4 = restoreRes.body.version as LatestVersion;
      assert.equal(v4.versionNumber, 4);
      assert.equal(v4.source, 'restore');
      assert.equal(v4.parentVersionId, v2.versionId);
      assert.equal(v4.scadCode, v2.scadCode);
      assert.deepEqual(v4.images, [{ imageId, role: 'geometry' }]);
    });

    it('deleting a project with versions, images, and dual-role version_images cascades cleanly', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Dual Role Cascade');
      const imageId = await insertProjectImage(pool, project.projectId);

      const v2Res = await alice
        .post(`/api/projects/${project.projectId}/versions`)
        .send({
          scadCode: `surface(file = "img_${imageId}.png");`,
          source: 'manual',
          prompt: null,
        });
      assert.equal(v2Res.status, 201);
      const v2 = v2Res.body.version as LatestVersion;

      // Add a second role ('reference') for the same image on the same version.
      await pool.query(
        'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
        [v2.versionId, imageId, 'reference'],
      );

      const delRes = await alice.delete(`/api/projects/${project.projectId}`);
      assert.equal(delRes.status, 200);
      assert.deepEqual(delRes.body, { ok: true });

      const remainingImages = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM images WHERE project_id = $1',
        [project.projectId],
      );
      assert.equal(Number(remainingImages.rows[0].count), 0);

      const remainingLinks = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM version_images WHERE version_id = $1',
        [v2.versionId],
      );
      assert.equal(Number(remainingLinks.rows[0].count), 0);
    });
  });
});
