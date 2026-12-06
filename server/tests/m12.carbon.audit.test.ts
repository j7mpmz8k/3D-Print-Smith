import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { ScadParser } from '../services/scadParser';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';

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

interface ProjectDetail {
  projectId: number;
  title: string;
  latestVersion: VersionDetail;
}

interface SignupUser {
  userId: number;
  username: string;
}

interface SignedUpAccount {
  agent: request.Agent;
  user: SignupUser;
}

function assertJsonErrorShape(response: request.Response, expectedStatus: number): void {
  assert.equal(
    response.status,
    expectedStatus,
    `expected HTTP ${expectedStatus}, got ${response.status}: ${response.text}`,
  );
  const contentType = response.headers['content-type'];
  assert.equal(typeof contentType, 'string');
  assert.match(contentType, /^application\/json/);
  assert.equal(typeof response.body, 'object');
  assert.notEqual(response.body, null);
  assert.deepEqual(Object.keys(response.body), ['error']);
  assert.equal(typeof response.body.error, 'string');
  assert.ok(response.body.error.length > 0);
  assert.equal(response.text.includes('    at '), false, 'must not leak stack trace');
  assert.equal(response.text.includes('SELECT '), false, 'must not leak SQL');
  assert.equal(response.text.includes('INSERT '), false, 'must not leak SQL');
}

function assertClientErrorJson(response: request.Response, allowedStatuses: number[]): void {
  assert.notEqual(
    response.status,
    500,
    `client input error must not return 500: ${response.text}`,
  );
  assert.ok(
    allowedStatuses.includes(response.status),
    `expected HTTP status in [${allowedStatuses.join(', ')}], got ${response.status}: ${response.text}`,
  );
  assertJsonErrorShape(response, response.status);
}

async function signUpAccount(app: Express, username: string): Promise<SignedUpAccount> {
  const agent = request.agent(app);
  const response = await agent
    .post('/api/auth/signup')
    .send({ username, password: VALID_PASSWORD });
  assert.equal(response.status, 201);
  return {
    agent,
    user: response.body.user as SignupUser,
  };
}

async function createProject(agent: request.Agent, title: string): Promise<ProjectDetail> {
  const response = await agent.post('/api/projects').send({ title });
  assert.equal(response.status, 201);
  return response.body.project as ProjectDetail;
}

async function insertProjectImage(pool: Pool, projectId: number): Promise<number> {
  const inserted = await pool.query<{ image_id: number }>(
    `INSERT INTO images (project_id, original_filename, mime_type, width, height, data)
     VALUES ($1, 'litho.png', 'image/png', 24, 24, $2)
     RETURNING image_id`,
    [projectId, Buffer.from([137, 80, 78, 71])],
  );
  return Number(inserted.rows[0].image_id);
}

describe('Milestone 1 + 2 retroactive Carbon audit', () => {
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

  describe('Auth, sessions, and Express error-handling boundaries', () => {
    it('BUG probe: stale session for a deleted user returns 401 on POST and GET /api/projects, never 500 or 200', async () => {
      const alice = await signUpAccount(app, 'alice');

      await pool.query('DELETE FROM users WHERE user_id = $1', [alice.user.userId]);

      const createResponse = await alice.agent
        .post('/api/projects')
        .send({ title: 'Orphan Attempt' });
      assertJsonErrorShape(createResponse, 401);

      const listResponse = await alice.agent.get('/api/projects');
      assertJsonErrorShape(listResponse, 401);
    });

    it('BUG probe: malformed URL percent-encoding in route params returns 4xx JSON { error }, never 500', async () => {
      const alice = await signUpAccount(app, 'alice');
      const project = await createProject(alice.agent, 'Encoding Check');

      const badProjectParam = await alice.agent.get('/api/projects/%E0%A4%A');
      assertClientErrorJson(badProjectParam, [400, 404]);

      const badVersionParam = await alice.agent.get(
        `/api/projects/${project.projectId}/versions/%E0%A4%A`,
      );
      assertClientErrorJson(badVersionParam, [400, 404]);
    });

    it('BUG probe: unsupported charset and corrupt compressed JSON bodies return 4xx JSON { error }, never 500', async () => {
      const unsupportedCharset = await request(app)
        .post('/api/auth/login')
        .set('Content-Type', 'application/json; charset=iso-8859-1')
        .send('{}');
      assertClientErrorJson(unsupportedCharset, [400, 415]);

      const corruptGzip = await request(app)
        .post('/api/auth/login')
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .send('not-a-valid-gzip-stream');
      assertClientErrorJson(corruptGzip, [400]);
    });
  });

  describe('ScadParser and version geometry derivation edge cases', () => {
    it('BUG probe: commented-out img_<id>.png references do not fail version saves or attach geometry links', async () => {
      const alice = await signUpAccount(app, 'alice');
      const project = await createProject(alice.agent, 'Commented References');
      const ownedImageId = await insertProjectImage(pool, project.projectId);

      const commentedOnlySave = await alice.agent
        .post(`/api/projects/${project.projectId}/versions`)
        .send({
          scadCode: [
            '// Example syntax: surface(file = "img_999.png", invert = true);',
            `/* Previously used: surface(file = "img_${ownedImageId}.png"); */`,
            'cube(15);',
          ].join('\n'),
          source: 'manual',
          prompt: null,
        });
      assert.equal(
        commentedOnlySave.status,
        201,
        `commented-out foreign image ref must not 400: ${commentedOnlySave.text}`,
      );
      const savedVersion = commentedOnlySave.body.version as VersionDetail;
      assert.deepEqual(savedVersion.images, []);

      const activePlusCommentSave = await alice.agent
        .post(`/api/projects/${project.projectId}/versions`)
        .send({
          scadCode: [
            `surface(file = "img_${ownedImageId}.png", invert = true); // replaces img_999.png`,
            'cube(15);',
          ].join('\n'),
          source: 'manual',
          prompt: null,
        });
      assert.equal(activePlusCommentSave.status, 201);
      const activeVersion = activePlusCommentSave.body.version as VersionDetail;
      assert.deepEqual(activeVersion.images, [{ imageId: ownedImageId, role: 'geometry' }]);
    });

    it('BUG probe: ScadParser ignores path-prefixed filenames and out-of-range >32-bit or Infinity image IDs', () => {
      const parser = new ScadParser();
      const hugeDigits = '9'.repeat(400);
      const scadCode = [
        'surface(file = "subdir/img_3.png");',
        'surface(file = "../img_4.png");',
        'surface(file = ".img_5.png");',
        'surface(file = "img_2147483648.png");',
        `surface(file = "img_${hugeDigits}.png");`,
      ].join('\n');

      assert.deepEqual(parser.extractGeometryImageIds(scadCode), []);

      const idMap = new Map<number, number>([
        [3, 30],
        [4, 40],
        [5, 50],
      ]);
      assert.equal(parser.rewriteImageIds(scadCode, idMap), scadCode);
    });

    it('ScadParser swaps overlapping image IDs (1 -> 2 and 2 -> 1) in a single pass without double-rewriting', () => {
      const parser = new ScadParser();
      const original = [
        'surface(file = "img_1.png", invert = true);',
        'translate([40, 0, 0]) surface(file = "img_2.png");',
        'translate([80, 0, 0]) surface(file = "img_1.png");',
      ].join('\n');
      const swapMap = new Map<number, number>([
        [1, 2],
        [2, 1],
      ]);

      const rewritten = parser.rewriteImageIds(original, swapMap);
      assert.equal(
        rewritten,
        [
          'surface(file = "img_2.png", invert = true);',
          'translate([40, 0, 0]) surface(file = "img_1.png");',
          'translate([80, 0, 0]) surface(file = "img_2.png");',
        ].join('\n'),
      );
      assert.deepEqual(parser.extractGeometryImageIds(rewritten), [2, 1]);
    });
  });

  describe('Transactional concurrency under mixed save, restore, and delete', () => {
    it('concurrent manual saves and restores serialize with contiguous version numbers and valid parentVersionId lineage', async () => {
      const alice = await signUpAccount(app, 'alice');
      const project = await createProject(alice.agent, 'Mixed Concurrency');
      const v1Id = project.latestVersion.versionId;

      const v2Response = await alice.agent
        .post(`/api/projects/${project.projectId}/versions`)
        .send({ scadCode: 'cube(20);', source: 'manual', prompt: null });
      assert.equal(v2Response.status, 201);
      const v2Id = (v2Response.body.version as VersionDetail).versionId;

      const operations = [
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(30);', source: 'manual', prompt: null }),
        alice.agent.post(`/api/projects/${project.projectId}/versions/${v1Id}/restore`),
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(40);', source: 'manual', prompt: null }),
        alice.agent.post(`/api/projects/${project.projectId}/versions/${v2Id}/restore`),
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(50);', source: 'manual', prompt: null }),
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(60);', source: 'manual', prompt: null }),
      ];

      const responses = await Promise.all(operations);
      for (const response of responses) {
        assert.equal(response.status, 201, `expected 201, got ${response.status}: ${response.text}`);
      }

      const listResponse = await alice.agent.get(`/api/projects/${project.projectId}/versions`);
      assert.equal(listResponse.status, 200);
      const allVersions = listResponse.body.versions as VersionDetail[];
      assert.equal(allVersions.length, 8);

      // Ordered oldest-first by versionNumber so we can verify every parent link.
      const byNumber = [...allVersions].sort((a, b) => a.versionNumber - b.versionNumber);
      assert.deepEqual(
        byNumber.map((version) => version.versionNumber),
        [1, 2, 3, 4, 5, 6, 7, 8],
      );

      for (const [index, version] of byNumber.entries()) {
        if (index === 0) {
          assert.equal(version.parentVersionId, null);
          continue;
        }
        if (version.source === 'manual') {
          const previousVersion = byNumber[index - 1];
          assert.equal(
            version.parentVersionId,
            previousVersion.versionId,
            `manual v${version.versionNumber} must point to immediately preceding v${previousVersion.versionNumber}`,
          );
        } else if (version.source === 'restore') {
          assert.ok(
            version.parentVersionId === v1Id || version.parentVersionId === v2Id,
            `restore v${version.versionNumber} must point to restored target version`,
          );
        }
      }
    });

    it('concurrent project delete racing with version saves and restores never returns 500 or leaves orphan rows', async () => {
      const alice = await signUpAccount(app, 'alice');
      const project = await createProject(alice.agent, 'Delete Race');
      const starterVersionId = project.latestVersion.versionId;

      const responses = await Promise.all([
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'cube(25);', source: 'manual', prompt: null }),
        alice.agent.delete(`/api/projects/${project.projectId}`),
        alice.agent
          .post(`/api/projects/${project.projectId}/versions`)
          .send({ scadCode: 'sphere(12);', source: 'manual', prompt: null }),
        alice.agent.post(
          `/api/projects/${project.projectId}/versions/${starterVersionId}/restore`,
        ),
      ]);

      for (const response of responses) {
        assert.notEqual(
          response.status,
          500,
          `concurrent delete + save must never 500: ${response.text}`,
        );
        assert.ok(
          response.status === 200 || response.status === 201 || response.status === 404,
          `unexpected status ${response.status}: ${response.text}`,
        );
        if (response.status === 404) {
          assertJsonErrorShape(response, 404);
        }
      }

      const remainingProjects = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM projects WHERE project_id = $1',
        [project.projectId],
      );
      assert.equal(Number(remainingProjects.rows[0].count), 0);

      const remainingVersions = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM versions WHERE project_id = $1',
        [project.projectId],
      );
      assert.equal(Number(remainingVersions.rows[0].count), 0);
    });
  });
});
