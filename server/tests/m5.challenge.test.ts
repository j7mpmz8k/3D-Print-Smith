import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VP8_SYNC_CODE = Buffer.from([0x9d, 0x01, 0x2a]);

interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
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

interface VersionDetail extends VersionSummary {
  scadCode: string;
  images: VersionImageLink[];
}

type RemixOrigin =
  | {
      status: 'available';
      projectId: number;
      projectTitle: string;
      ownerUsername: string;
      versionId: number;
      versionNumber: number;
    }
  | {
      status: 'deleted';
    };

interface ProjectSummary {
  projectId: number;
  title: string;
  visibility: 'private' | 'public';
  latestVersionNumber: number;
  latestVersionId: number;
  hasThumbnail: boolean;
  updatedAt: string;
}

interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  visibility: 'private' | 'public';
  ownerUserId: number;
  ownerUsername: string;
  isOwner: boolean;
  remixedFromVersionId: number | null;
  remixedFrom: RemixOrigin | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersion: VersionDetail;
}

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

interface ImageMeta {
  imageId: number;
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

function projectOf(response: request.Response): ProjectDetail {
  return response.body.project as ProjectDetail;
}

function versionOf(response: request.Response): VersionDetail {
  return response.body.version as VersionDetail;
}

function exploreOf(response: request.Response): ExploreResponse {
  return response.body as ExploreResponse;
}

function summariesOf(response: request.Response): ProjectSummary[] {
  return response.body.projects as ProjectSummary[];
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildPng(width: number, height: number, paddingBytes: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const chunks: Buffer[] = [PNG_SIGNATURE, pngChunk('IHDR', header)];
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

function buildWebp(width: number, height: number): Buffer {
  const frame = Buffer.alloc(10);
  VP8_SYNC_CODE.copy(frame, 3);
  frame.writeUInt16LE(width & 0x3fff, 6);
  frame.writeUInt16LE(height & 0x3fff, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8 ', 0, 'ascii');
  chunkHeader.writeUInt32LE(frame.length, 4);
  const vp8Chunk = Buffer.concat([chunkHeader, frame]);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(4 + vp8Chunk.length, 4);
  riffHeader.write('WEBP', 8, 'ascii');
  return Buffer.concat([riffHeader, vp8Chunk]);
}

function containsLoneSurrogate(value: string): boolean {
  for (const [index] of Array.from({ length: value.length }).entries()) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = index > 0 ? value.charCodeAt(index - 1) : 0;
      if (prev < 0xd800 || prev > 0xdbff) {
        return true;
      }
    }
  }
  return false;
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

async function uploadProjectImage(
  agent: request.Agent,
  projectId: number,
  png: Buffer,
  filename: string,
): Promise<number> {
  const response = await agent
    .post(`/api/projects/${projectId}/images`)
    .attach('file', png, { filename, contentType: 'image/png' });
  assert.equal(response.status, 201);
  return (response.body.image as ImageMeta).imageId;
}

async function saveVersion(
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

describe('Milestone 5 adversarial challenge', () => {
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

  describe('1. Explore query abuse, pagination & SQL correctness', () => {
    it('rejects array/object query params and non-canonical page formats, handles huge page offsets without SQL overflow, and avoids Cartesian remixCount blowup', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const carol = await signUp(app, 'carol');

      // Duplicate & nested query parameters parse to string[] / object in Express -> must 400.
      const malformedQueries = [
        '/api/explore?page=1&page=2',
        '/api/explore?search=box&search=lamp',
        '/api/explore?page[nested]=1',
        '/api/explore?search[nested]=box',
        '/api/explore?page=%201%20',
        '/api/explore?page=%2B1',
        '/api/explore?page=01',
        '/api/explore?page=1e2',
        '/api/explore?page=1.0',
        '/api/explore?page=Infinity',
      ];
      for (const path of malformedQueries) {
        assertErrorJson(await request(app).get(path), 400);
      }

      // Maximum 32-bit page (2147483647 -> OFFSET 42949672920 > INT32_MAX) must not 500.
      const maxPageRes = await request(app).get('/api/explore').query({ page: '2147483647' });
      assert.equal(maxPageRes.status, 200);
      const maxPageBody = exploreOf(maxPageRes);
      assert.deepEqual(maxPageBody.projects, []);
      assert.equal(maxPageBody.page, 2147483647);
      assert.equal(maxPageBody.totalCount, 0);
      assert.equal(maxPageBody.totalPages, 0);

      // Multi-version, multi-remix Cartesian-join stress check:
      // Hub has 4 versions; Bob remixes v1 & v2 (2 remix projects), Carol remixes v3 (1 remix project),
      // and Bob saves extra versions inside his remix. Hub's remixCount must be 3 (not 4*3 = 12).
      const hub = await createProject(alice, 'Multi-Version Hub 🌟');
      const v2 = await saveVersion(alice, hub.projectId, 'cube(20);');
      const v3 = await saveVersion(alice, hub.projectId, 'cube(30);');
      const v4 = await saveVersion(alice, hub.projectId, 'cube(40);');
      await publishProject(alice, hub.projectId);

      const bobR1 = projectOf(
        await bob
          .post(`/api/projects/${hub.projectId}/remix`)
          .send({ versionId: hub.latestVersion.versionId }),
      );
      await saveVersion(bob, bobR1.projectId, 'cube(15);');
      await saveVersion(bob, bobR1.projectId, 'cube(16);');

      const bobR2 = await bob
        .post(`/api/projects/${hub.projectId}/remix`)
        .send({ versionId: v2.versionId });
      assert.equal(bobR2.status, 201);

      const carolR1 = await carol
        .post(`/api/projects/${hub.projectId}/remix`)
        .send({ versionId: v3.versionId });
      assert.equal(carolR1.status, 201);

      const exploreRes = await request(app).get('/api/explore').query({ search: '  🌟  ' });
      assert.equal(exploreRes.status, 200);
      const listing = exploreOf(exploreRes);
      assert.equal(listing.totalCount, 1);
      assert.equal(listing.totalPages, 1);
      assert.equal(listing.projects.length, 1);
      assert.equal(listing.projects[0].projectId, hub.projectId);
      assert.equal(listing.projects[0].latestVersionId, v4.versionId);
      assert.equal(listing.projects[0].latestVersionNumber, 4);
      assert.equal(listing.projects[0].remixCount, 3);
    });

    it('BUG probe: GET /api/explore rejects C1 control characters (0x80..0x9f) in search query with 400', async () => {
      for (const badSearch of ['lamp\u0080stand', 'lamp\u0085stand', 'lamp\u009fstand']) {
        const res = await request(app).get('/api/explore').query({ search: badSearch });
        assertErrorJson(res, 400);
      }
    });
  });

  describe('2. Remix security, title truncation, image ID rewriting & concurrency', () => {
    it('handles 100-char ASCII & idempotent (Remix) titles, commented vs multi-image SCAD rewrites, concurrent remixes, and multi-hop cascade deletes', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const carol = await signUp(app, 'carol');

      // 100-char ASCII title caps cleanly at 100 chars and remixing again is idempotent.
      const maxAscii = await createProject(alice, 'X'.repeat(100));
      await publishProject(alice, maxAscii.projectId);
      const r1 = projectOf(
        await bob
          .post(`/api/projects/${maxAscii.projectId}/remix`)
          .send({ versionId: maxAscii.latestVersion.versionId }),
      );
      assert.equal(r1.title.length, 100);
      assert.equal(r1.title, `${'X'.repeat(92)} (Remix)`);
      await publishProject(bob, r1.projectId);

      const r2 = projectOf(
        await carol
          .post(`/api/projects/${r1.projectId}/remix`)
          .send({ versionId: r1.latestVersion.versionId }),
      );
      assert.equal(r2.title, r1.title);

      // Multi-image + commented-out reference + dual-role remix + multi-hop cascade delete.
      const source = await createProject(alice, 'Commented Image Source');
      const img1 = await uploadProjectImage(alice, source.projectId, buildPng(16, 16, 0), 'a.png');
      const img2 = await uploadProjectImage(alice, source.projectId, buildPng(20, 20, 0), 'b.png');
      const imgUnused = await uploadProjectImage(
        alice,
        source.projectId,
        buildPng(12, 12, 0),
        'unused.png',
      );

      const scad = [
        `// commented out: surface(file = "img_${img1}.png"); and img_${imgUnused}.png`,
        `/* block comment: surface("img_${img2}.png"); */`,
        `surface(file = "img_${img2}.png", invert = true);`,
        `translate([30, 0, 0]) surface(file = "img_${img1}.png", invert = false);`,
        `translate([60, 0, 0]) surface(file = "img_${img2}.png", invert = true);`,
      ].join('\n');
      const sourceV2 = await saveVersion(alice, source.projectId, scad);
      // Seed dual-role ('reference' + 'geometry') on img1 so cascade delete exercises NO ACTION FK.
      await pool.query(
        'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
        [sourceV2.versionId, img1, 'reference'],
      );
      await publishProject(alice, source.projectId);

      // Concurrent remixes of the same public version must all succeed independently.
      const parallelResponses = await Promise.all([
        bob.post(`/api/projects/${source.projectId}/remix`).send({ versionId: sourceV2.versionId }),
        carol
          .post(`/api/projects/${source.projectId}/remix`)
          .send({ versionId: sourceV2.versionId }),
      ]);
      assert.equal(parallelResponses[0].status, 201);
      assert.equal(parallelResponses[1].status, 201);

      const bobRemix = projectOf(parallelResponses[0]);
      const carolRemix = projectOf(parallelResponses[1]);
      assert.notEqual(bobRemix.projectId, carolRemix.projectId);

      // Commented-out image IDs stay untouched; live image IDs rewrite cleanly with zero cross-contamination;
      // unreferenced project image (imgUnused) is NOT copied into the remix.
      assert.ok(
        bobRemix.latestVersion.scadCode.includes(
          `// commented out: surface(file = "img_${img1}.png"); and img_${imgUnused}.png`,
        ),
      );
      assert.ok(
        bobRemix.latestVersion.scadCode.includes(`/* block comment: surface("img_${img2}.png"); */`),
      );
      const bobImagesRes = await bob.get(`/api/projects/${bobRemix.projectId}/images`);
      assert.equal(bobImagesRes.status, 200);
      assert.equal((bobImagesRes.body.images as ImageMeta[]).length, 2);
      assert.equal(bobRemix.latestVersion.images.length, 3);

      // Deleting the remixed project (bobRemix) cascades its dual-role version_images & images cleanly
      // without touching Alice's source or Carol's remix.
      const delBob = await bob.delete(`/api/projects/${bobRemix.projectId}`);
      assert.equal(delBob.status, 200);
      assert.equal((await alice.get(`/api/images/${img1}`)).status, 200);
      assert.equal((await carol.get(`/api/projects/${carolRemix.projectId}`)).status, 200);
    });

    it('BUG probe: deriveRemixTitle does not split UTF-16 surrogate pairs into U+FFFD, and project titles reject lone surrogates and C1 controls', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');

      // 'A'.repeat(91) + '🚀' is 93 UTF-16 code units ('🚀' spans indices 91..92).
      // Truncating to maxBaseLength = 92 with .slice(0, 92) splits the surrogate pair,
      // leaving a lone high surrogate (\uD83D) that Postgres UTF-8 turns into U+FFFD ('\ufffd').
      const emojiTitle = `${'A'.repeat(91)}🚀`;
      assert.equal(emojiTitle.length, 93);
      const source = await createProject(alice, emojiTitle);
      await publishProject(alice, source.projectId);

      const remixRes = await bob
        .post(`/api/projects/${source.projectId}/remix`)
        .send({ versionId: source.latestVersion.versionId });
      assert.equal(remixRes.status, 201);
      const remix = projectOf(remixRes);
      assert.equal(
        remix.title.includes('\ufffd'),
        false,
        `remixed title must not contain U+FFFD mojibake, got: ${remix.title}`,
      );
      assert.equal(
        containsLoneSurrogate(remix.title),
        false,
        'remixed title must not contain lone UTF-16 surrogates',
      );
      assert.equal(remix.title, `${'A'.repeat(91)} (Remix)`);

      // Direct title creation/update must also reject lone surrogates and C1 control characters.
      for (const badTitle of ['Bad\ud800Title', 'Bad\udfffTitle', 'Bad\u0080Title', 'Bad\u009fTitle']) {
        assertErrorJson(await alice.post('/api/projects').send({ title: badTitle }), 400);
      }
    });

    it('BUG probe: concurrent DELETE or unpublish racing against POST /api/projects/:projectId/remix never 500s on FK violation or commits after unpublish', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');

      // 1. Concurrent DELETE vs parallel remixes: every remix must return 201 or 404 JSON, NEVER 500 (23503 FK error).
      for (const round of [1, 2, 3, 4, 5]) {
        const doomed = await createProject(alice, `Doomed Race ${round}`);
        const imgA = await uploadProjectImage(alice, doomed.projectId, buildPng(16, 16, 0), 'a.png');
        const imgB = await uploadProjectImage(alice, doomed.projectId, buildPng(16, 16, 0), 'b.png');
        const targetVer = await saveVersion(
          alice,
          doomed.projectId,
          `surface("img_${imgA}.png"); translate([20,0,0]) surface("img_${imgB}.png");`,
        );
        await publishProject(alice, doomed.projectId);

        const outcomes = await Promise.all([
          bob.post(`/api/projects/${doomed.projectId}/remix`).send({ versionId: targetVer.versionId }),
          bob.post(`/api/projects/${doomed.projectId}/remix`).send({ versionId: targetVer.versionId }),
          bob.post(`/api/projects/${doomed.projectId}/remix`).send({ versionId: targetVer.versionId }),
          bob.post(`/api/projects/${doomed.projectId}/remix`).send({ versionId: targetVer.versionId }),
          alice.delete(`/api/projects/${doomed.projectId}`),
        ]);

        const deleteRes = outcomes[4];
        assert.equal(deleteRes.status, 200);
        for (const remixOutcome of outcomes.slice(0, 4)) {
          assert.ok(
            remixOutcome.status === 201 || remixOutcome.status === 404,
            `concurrent remix during DELETE returned unexpected status ${remixOutcome.status}: ${remixOutcome.text}`,
          );
          if (remixOutcome.status === 404) {
            assertErrorJson(remixOutcome, 404);
          }
        }
      }

      // 2. Concurrent unpublish vs remix: once PATCH { visibility: 'private' } commits (200),
      // no in-flight remix that neglected to hold FOR SHARE on projects may finish afterwards.
      let unpublishFinishedBeforeRemix = false;
      for (const round of [1, 2, 3, 4, 5]) {
        const toggled = await createProject(alice, `Unpublish Race ${round}`);
        for (const idx of [1, 2, 3, 4, 5, 6]) {
          await uploadProjectImage(alice, toggled.projectId, buildPng(24, 24, 2048), `p${idx}.png`);
        }
        const imgs = (await alice.get(`/api/projects/${toggled.projectId}/images`)).body
          .images as ImageMeta[];
        const scadLines: string[] = [];
        for (const [offset, img] of imgs.entries()) {
          scadLines.push(`translate([${offset * 10}, 0, 0]) surface("img_${img.imageId}.png");`);
        }
        const v2 = await saveVersion(alice, toggled.projectId, scadLines.join('\n'));
        await publishProject(alice, toggled.projectId);

        let unpublishDone = false;
        let remixFinishedAfterUnpublish = false;

        const remixPromise = bob
          .post(`/api/projects/${toggled.projectId}/remix`)
          .send({ versionId: v2.versionId })
          .then((res) => {
            if (res.status === 201 && unpublishDone) {
              remixFinishedAfterUnpublish = true;
            }
            return res;
          });

        const unpublishPromise = alice
          .patch(`/api/projects/${toggled.projectId}`)
          .send({ visibility: 'private' })
          .then((res) => {
            assert.equal(res.status, 200);
            unpublishDone = true;
            return res;
          });

        const [remixRes] = await Promise.all([remixPromise, unpublishPromise]);
        assert.ok(remixRes.status === 201 || remixRes.status === 404);
        if (remixFinishedAfterUnpublish) {
          unpublishFinishedBeforeRemix = true;
        }
      }
      assert.equal(
        unpublishFinishedBeforeRemix,
        false,
        'an unpublish PATCH must wait for in-flight remixes (FOR SHARE) or cause subsequent remixes to 404',
      );
    });

    it('BUG probe: GET /api/projects/:projectId redacts remixedFromVersionId to null for non-owners when the source project is unpublished', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const carol = await signUp(app, 'carol');

      const source = await createProject(alice, 'Private Secret Origin');
      await publishProject(alice, source.projectId);
      const sourceVersionId = source.latestVersion.versionId;

      const bobRemix = projectOf(
        await bob
          .post(`/api/projects/${source.projectId}/remix`)
          .send({ versionId: sourceVersionId }),
      );
      await publishProject(bob, bobRemix.projectId);

      // Alice unpublishes her original project back to private.
      const unpub = await alice
        .patch(`/api/projects/${source.projectId}`)
        .send({ visibility: 'private' });
      assert.equal(unpub.status, 200);

      // Alice (the source owner) may still see her own versionId & attribution:
      const aliceView = projectOf(await alice.get(`/api/projects/${bobRemix.projectId}`));
      assert.equal(aliceView.remixedFromVersionId, sourceVersionId);
      assert.deepEqual(aliceView.remixedFrom, {
        status: 'available',
        projectId: source.projectId,
        projectTitle: 'Private Secret Origin',
        ownerUsername: 'alice',
        versionId: sourceVersionId,
        versionNumber: 1,
      });

      // Non-owners of the private source (Bob, Carol, and anonymous viewers) see
      // remixedFrom: { status: 'deleted' } AND must ALSO see remixedFromVersionId: null
      // so unpublished originals are indistinguishable from genuinely deleted originals.
      for (const viewer of [
        await bob.get(`/api/projects/${bobRemix.projectId}`),
        await carol.get(`/api/projects/${bobRemix.projectId}`),
        await request(app).get(`/api/projects/${bobRemix.projectId}`),
      ]) {
        assert.equal(viewer.status, 200);
        const detail = projectOf(viewer);
        assert.deepEqual(detail.remixedFrom, { status: 'deleted' });
        assert.equal(
          detail.remixedFromVersionId,
          null,
          'remixedFromVersionId must be null whenever remixedFrom is masked as deleted',
        );
      }
    });
  });

  describe('3. Thumbnail upload/serve security, headers & restore lifecycle', () => {
    it('validates 2048px boundary, overwrites thumbnails, rejects corrupt/zero-dim/WebP/multi-file/bad-field uploads with 400, and sets security headers', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Thumbnail Fuzz');
      const versionId = project.latestVersion.versionId;
      const uploadPath = `/api/projects/${project.projectId}/versions/${versionId}/thumbnail`;

      // Corrupt / zero-dim / spoofed WebP / GIF / unexpected field / multiple files / truncated stream -> 400 JSON.
      const invalidBuffers = [
        Buffer.alloc(0),
        PNG_SIGNATURE,
        Buffer.concat([PNG_SIGNATURE, Buffer.alloc(25, 0)]),
        buildPng(0, 32, 0),
        buildPng(32, 0, 0),
        buildPng(0, 0, 0),
        buildWebp(64, 64),
        Buffer.from('GIF89a\x10\x00\x10\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x10\x00\x10\x00\x00\x02\x02D\x01\x00;', 'binary'),
      ];
      for (const badData of invalidBuffers) {
        const res = await alice
          .put(uploadPath)
          .attach('thumbnail', badData, { filename: 'bad.png', contentType: 'image/png' });
        assertErrorJson(res, 400);
      }

      const wrongField = await alice
        .put(uploadPath)
        .attach('file', buildPng(16, 16, 0), { filename: 'wrong.png', contentType: 'image/png' });
      assertErrorJson(wrongField, 400);

      const twoFiles = await alice
        .put(uploadPath)
        .attach('thumbnail', buildPng(16, 16, 0), { filename: 'one.png', contentType: 'image/png' })
        .attach('thumbnail', buildPng(16, 16, 0), { filename: 'two.png', contentType: 'image/png' });
      assertErrorJson(twoFiles, 400);

      const truncatedStream = await alice
        .put(uploadPath)
        .set('Content-Type', 'multipart/form-data; boundary=thumbbound')
        .send(
          '--thumbbound\r\n' +
            'Content-Disposition: form-data; name="thumbnail"; filename="cut.png"\r\n' +
            'Content-Type: image/png\r\n\r\n' +
            'partial-data-without-closing-boundary',
        );
      assertErrorJson(truncatedStream, 400);

      // Exact 2048x2048 boundary succeeds (200), and overwriting replaces stored bytes cleanly.
      const boundaryPng = buildPng(2048, 2048, 0);
      const firstOk = await alice
        .put(uploadPath)
        .attach('thumbnail', boundaryPng, { filename: 'max.png', contentType: 'image/png' });
      assert.equal(firstOk.status, 200);
      assert.deepEqual(firstOk.body, { ok: true, versionId, hasThumbnail: true });

      const replacementPng = buildPng(64, 48, 16);
      const overwriteOk = await alice
        .put(uploadPath)
        .attach('thumbnail', replacementPng, { filename: 'next.png', contentType: 'image/png' });
      assert.equal(overwriteOk.status, 200);

      const served = await alice.get(`/api/versions/${versionId}/thumbnail`);
      assert.equal(served.status, 200);
      assert.equal(served.headers['content-type'], 'image/png');
      assert.equal(served.headers['x-content-type-options'], 'nosniff');
      assert.equal(served.headers['cache-control'], 'private, max-age=60');
      assert.ok((served.body as Buffer).equals(replacementPng));
    });

    it('BUG probe: PUT .../thumbnail rejects missing or cross-project versionIds with 404 before buffering >2 MB or inspecting multipart fields', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');
      const aliceProject = await createProject(alice, 'Alice Target');
      const aliceOther = await createProject(alice, 'Alice Other');
      const bobPrivate = await createProject(bob, 'Bob Secret');

      const smallPng = buildPng(16, 16, 0);
      const oversizedPng = buildPng(16, 16, MAX_THUMBNAIL_BYTES);

      for (const badVersionId of [
        999999,
        aliceOther.latestVersion.versionId,
        bobPrivate.latestVersion.versionId,
      ]) {
        const targetPath = `/api/projects/${aliceProject.projectId}/versions/${badVersionId}/thumbnail`;

        // Wrong multipart field name on a missing/foreign versionId must 404, not 400.
        const wrongFieldRes = await alice
          .put(targetPath)
          .attach('unexpectedField', smallPng, { filename: 'x.png', contentType: 'image/png' });
        assertErrorJson(wrongFieldRes, 404);

        // Missing file field on a missing/foreign versionId must 404, not 400.
        const emptyFormRes = await alice.put(targetPath).field('note', 'probe');
        assertErrorJson(emptyFormRes, 404);

        // >2 MB body on a missing/foreign versionId must 404 before multer buffers 2 MB and throws 413.
        const oversizedRes = await alice
          .put(targetPath)
          .attach('thumbnail', oversizedPng, { filename: 'big.png', contentType: 'image/png' });
        assertErrorJson(oversizedRes, 404);
      }
    });

    it('BUG probe: GET /api/versions/:versionId/thumbnail returns uniform 404 JSON indistinguishable from nonexistent versionIds when the project is private', async () => {
      const alice = await signUp(app, 'alice');
      const bob = await signUp(app, 'bob');

      const privateNoThumb = await createProject(alice, 'Private Without Thumb');
      const privateWithThumb = await createProject(alice, 'Private With Thumb');
      await alice
        .put(
          `/api/projects/${privateWithThumb.projectId}/versions/${privateWithThumb.latestVersion.versionId}/thumbnail`,
        )
        .attach('thumbnail', buildPng(32, 32, 0), { filename: 't.png', contentType: 'image/png' });

      const baselineMissing = await request(app).get('/api/versions/999999/thumbnail');
      assertErrorJson(baselineMissing, 404);

      for (const caller of [request(app), bob]) {
        const resNoThumb = await caller.get(
          `/api/versions/${privateNoThumb.latestVersion.versionId}/thumbnail`,
        );
        const resWithThumb = await caller.get(
          `/api/versions/${privateWithThumb.latestVersion.versionId}/thumbnail`,
        );
        assertErrorJson(resNoThumb, 404);
        assertErrorJson(resWithThumb, 404);
        assert.deepEqual(
          resNoThumb.body,
          baselineMissing.body,
          'private version without thumbnail must not leak existence via distinct 404 message',
        );
        assert.deepEqual(
          resWithThumb.body,
          baselineMissing.body,
          'private version with thumbnail must not leak existence via distinct 404 message',
        );
      }
    });

    it('BUG probe: restoring a version with a thumbnail preserves hasThumbnail on the restored version, Dashboard, and Explore', async () => {
      const alice = await signUp(app, 'alice');
      const project = await createProject(alice, 'Restorable Thumb');
      const v1Id = project.latestVersion.versionId;
      const thumbBytes = buildPng(48, 36, 0);

      const uploadRes = await alice
        .put(`/api/projects/${project.projectId}/versions/${v1Id}/thumbnail`)
        .attach('thumbnail', thumbBytes, { filename: 'v1.png', contentType: 'image/png' });
      assert.equal(uploadRes.status, 200);

      await saveVersion(alice, project.projectId, 'cube(50);');
      await publishProject(alice, project.projectId);

      // Restoring v1 creates v3 with identical scadCode; its thumbnail must carry over
      // so Dashboard and Explore do not regress to hasThumbnail: false.
      const restoreRes = await alice.post(
        `/api/projects/${project.projectId}/versions/${v1Id}/restore`,
      );
      assert.equal(restoreRes.status, 201);
      const restored = versionOf(restoreRes);
      assert.equal(restored.hasThumbnail, true);

      const thumbGet = await request(app).get(`/api/versions/${restored.versionId}/thumbnail`);
      assert.equal(thumbGet.status, 200);
      assert.ok((thumbGet.body as Buffer).equals(thumbBytes));

      const dashboard = summariesOf(await alice.get('/api/projects'));
      assert.equal(dashboard[0].hasThumbnail, true);

      const explore = exploreOf(await request(app).get('/api/explore'));
      assert.equal(explore.projects[0].hasThumbnail, true);
    });
  });
});
