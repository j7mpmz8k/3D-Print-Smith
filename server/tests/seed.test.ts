import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { seedDatabase } from '../seed';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const DEMO_USERNAME = 'demo';
const DEMO_PASSWORD = 'demo-password-123';
const MOUNTAIN_TITLE = 'Mountain Sunset Lithophane';
const OWL_TITLE = 'Sculpted Owl Figurine';
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SAMPLE_TITLES = [
  'Adjustable Phone Stand',
  'Mountain Sunset Lithophane',
  'Sculpted Owl Figurine',
  'Snap-Fit Storage Box',
];

interface UserPayload {
  userId: number;
  username: string;
}

interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
}

interface VersionCadAssetLink {
  cadAssetId: number;
  filename: string;
  storedFormat: string;
}

interface VersionDetail {
  versionId: number;
  versionNumber: number;
  source: string;
  scadCode: string;
  images: VersionImageLink[];
  cadAssets: VersionCadAssetLink[];
}

interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  ownerUsername: string;
  publishedAt: string | null;
  latestVersion: VersionDetail;
}

interface ExploreProjectSummary {
  projectId: number;
  title: string;
  description: string;
  ownerUsername: string;
  publishedAt: string | null;
}

interface ExploreResponse {
  projects: ExploreProjectSummary[];
  totalCount: number;
}

interface StlBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

interface SupportFile {
  filename: string;
  data: Buffer;
}

function range(length: number): number[] {
  return Array.from({ length }, (_, index) => index);
}

// Binary STL: 80-byte header, little-endian uint32 triangle count at offset
// 80, then one 50-byte record per triangle (normal + 3 vertices as floats).
function stlBounds(bytes: Uint8Array): StlBounds {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triangles = view.getUint32(80, true);
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const triangle of range(triangles)) {
    const triangleStart = 84 + triangle * 50;
    for (const vertex of range(3)) {
      const vertexStart = triangleStart + 12 + vertex * 12;
      const x = view.getFloat32(vertexStart, true);
      const y = view.getFloat32(vertexStart + 4, true);
      const z = view.getFloat32(vertexStart + 8, true);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

describe('seed script', () => {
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

  // Node cannot fetch the package's file:// WASM URL, so boot it through the
  // instantiateWasm hook the package documents for Node/Deno (same as
  // lithophane.test.ts). A fresh instance per compile, per AGENTS.md #5.
  const wasmPath = fileURLToPath(
    new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
  );

  async function compileScadToStl(scadCode: string, supportFiles: SupportFile[]): Promise<Uint8Array> {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const instance = await OpenSCAD({
      noInitialRun: true,
      print: (text: string) => {
        stdoutLines.push(text);
      },
      printErr: (text: string) => {
        stderrLines.push(text);
      },
      instantiateWasm: (imports: unknown, receiveInstance: (instance: unknown) => void) => {
        return WebAssembly.instantiate(readFileSync(wasmPath), imports as WebAssembly.Imports).then(
          (result) => {
            receiveInstance(result.instance);
            return result.instance.exports;
          },
        );
      },
    });

    for (const file of supportFiles) {
      instance.FS.writeFile(`/${file.filename}`, file.data);
    }
    instance.FS.writeFile('/input.scad', scadCode);

    const exitCode = instance.callMain([
      '/input.scad',
      '--backend=manifold',
      '--export-format=binstl',
      '-o',
      '/output.stl',
    ]);
    assert.equal(
      exitCode,
      0,
      `OpenSCAD exited with ${exitCode}: ${stderrLines.join('\n') || stdoutLines.join('\n')}`,
    );
    return instance.FS.readFile('/output.stl', { encoding: 'binary' });
  }

  async function fetchProjectByTitle(title: string): Promise<ProjectDetail> {
    const listing = await request(app).get('/api/explore');
    assert.equal(listing.status, 200);
    const explore = listing.body as ExploreResponse;
    for (const project of explore.projects) {
      if (project.title === title) {
        const detail = await request(app).get(`/api/projects/${project.projectId}`);
        assert.equal(detail.status, 200);
        return (detail.body as { project: ProjectDetail }).project;
      }
    }
    assert.fail(`project "${title}" is missing from explore`);
  }

  it('seeds twice in a row without duplicating the demo user, projects, versions or images', async () => {
    await seedDatabase(pool);
    await seedDatabase(pool);

    const users = await pool.query<{ user_count: string }>(
      'SELECT COUNT(*) AS user_count FROM users WHERE username = $1',
      [DEMO_USERNAME],
    );
    assert.equal(Number(users.rows[0].user_count), 1);

    const projects = await pool.query<{ title: string }>(
      `SELECT p.title
       FROM projects p
       JOIN users u ON u.user_id = p.owner_user_id
       WHERE u.username = $1 AND p.visibility = 'public'
       ORDER BY p.title`,
      [DEMO_USERNAME],
    );
    assert.deepEqual(
      projects.rows.map((row) => row.title),
      SAMPLE_TITLES,
    );

    const versions = await pool.query<{ title: string; version_count: string }>(
      `SELECT p.title, COUNT(v.version_id) AS version_count
       FROM projects p
       JOIN users u ON u.user_id = p.owner_user_id
       JOIN versions v ON v.project_id = p.project_id
       WHERE u.username = $1
       GROUP BY p.title`,
      [DEMO_USERNAME],
    );
    assert.equal(versions.rows.length, 4);
    for (const row of versions.rows) {
      assert.equal(
        Number(row.version_count),
        2,
        `"${row.title}" should keep exactly its starter version plus the seeded version`,
      );
    }

    const images = await pool.query<{ image_count: string }>(
      `SELECT COUNT(i.image_id) AS image_count
       FROM images i
       JOIN projects p ON p.project_id = i.project_id
       JOIN users u ON u.user_id = p.owner_user_id
       WHERE u.username = $1`,
      [DEMO_USERNAME],
    );
    assert.equal(Number(images.rows[0].image_count), 1);

    const cadAssets = await pool.query<{ asset_count: string }>(
      `SELECT COUNT(ca.cad_asset_id) AS asset_count
       FROM cad_assets ca
       JOIN projects p ON p.project_id = ca.project_id
       JOIN users u ON u.user_id = p.owner_user_id
       WHERE u.username = $1`,
      [DEMO_USERNAME],
    );
    assert.equal(Number(cadAssets.rows[0].asset_count), 1);
  });

  it('lets the seeded demo account log in with its documented password', async () => {
    await seedDatabase(pool);

    const response = await request(app)
      .post('/api/auth/login')
      .send({ username: DEMO_USERNAME, password: DEMO_PASSWORD });

    assert.equal(response.status, 200);
    const user = response.body.user as UserPayload;
    assert.equal(user.username, DEMO_USERNAME);
    assert.ok(user.userId > 0);
  });

  it('lists exactly the four seeded public projects on explore with descriptions', async () => {
    await seedDatabase(pool);

    const response = await request(app).get('/api/explore');
    assert.equal(response.status, 200);
    const explore = response.body as ExploreResponse;
    assert.equal(explore.totalCount, 4);
    assert.deepEqual(
      explore.projects.map((project) => project.title).sort(),
      SAMPLE_TITLES,
    );
    for (const project of explore.projects) {
      assert.equal(project.ownerUsername, DEMO_USERNAME);
      assert.ok(project.description.length > 0, `"${project.title}" needs a description`);
      assert.ok(project.publishedAt !== null, `"${project.title}" should be published`);
    }
  });

  it('links the mountain heightmap image from the latest version and serves its PNG bytes', async () => {
    await seedDatabase(pool);

    const mountain = await fetchProjectByTitle(MOUNTAIN_TITLE);
    assert.equal(mountain.latestVersion.versionNumber, 2);
    assert.equal(mountain.latestVersion.source, 'lithophane');
    const geometryLinks = mountain.latestVersion.images.filter(
      (link) => link.role === 'geometry',
    );
    assert.equal(geometryLinks.length, 1);
    const imageId = geometryLinks[0].imageId;

    assert.ok(
      mountain.latestVersion.scadCode.includes(`img_${imageId}.png`),
      'the latest version scadCode must reference img_<imageId>.png',
    );

    const response = await request(app).get(`/api/images/${imageId}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'image/png');
    const bytes: Buffer = response.body;
    assert.ok(Buffer.isBuffer(bytes));
    assert.deepEqual(Array.from(bytes.subarray(0, PNG_MAGIC.length)), PNG_MAGIC);
  });

  it('links the sculpted owl CAD STL from the latest version and serves its binary STL bytes', async () => {
    await seedDatabase(pool);

    const owl = await fetchProjectByTitle(OWL_TITLE);
    assert.equal(owl.latestVersion.versionNumber, 2);
    assert.equal(owl.latestVersion.source, 'ai');
    assert.equal(owl.latestVersion.cadAssets.length, 1);
    const cadAsset = owl.latestVersion.cadAssets[0];

    assert.ok(
      owl.latestVersion.scadCode.includes(`cad_${cadAsset.cadAssetId}.stl`),
      'the latest version scadCode must reference cad_<cadAssetId>.stl',
    );

    const response = await request(app).get(`/api/cad-assets/${cadAsset.cadAssetId}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'application/octet-stream');
    const bytes: Buffer = response.body;
    assert.ok(Buffer.isBuffer(bytes));
    assert.ok(bytes.byteLength >= 84);
    const triangles = bytes.readUInt32LE(80);
    assert.ok(triangles > 0);
    assert.equal(bytes.byteLength, 84 + triangles * 50);
  });

  it('compiles all four seeded latest versions into non-empty binary STLs with positive bounds', async () => {
    await seedDatabase(pool);

    for (const title of SAMPLE_TITLES) {
      const project = await fetchProjectByTitle(title);
      assert.equal(project.latestVersion.versionNumber, 2, `"${title}" latest version`);

      const supportFiles: SupportFile[] = [];
      if (title === MOUNTAIN_TITLE) {
        const geometry = project.latestVersion.images.find((link) => link.role === 'geometry');
        if (geometry === undefined) {
          assert.fail('the mountain project must link a geometry image');
        }
        const pngResponse = await request(app).get(`/api/images/${geometry.imageId}`);
        assert.equal(pngResponse.status, 200);
        const pngBytes: Buffer = pngResponse.body;
        supportFiles.push({ filename: `img_${geometry.imageId}.png`, data: pngBytes });
      }
      if (title === OWL_TITLE) {
        const cadAsset = project.latestVersion.cadAssets[0];
        if (cadAsset === undefined) {
          assert.fail('the owl project must link a CAD STL asset');
        }
        const stlResponse = await request(app).get(`/api/cad-assets/${cadAsset.cadAssetId}`);
        assert.equal(stlResponse.status, 200);
        const stlBytes: Buffer = stlResponse.body;
        supportFiles.push({ filename: cadAsset.filename, data: stlBytes });
      }

      const stl = await compileScadToStl(project.latestVersion.scadCode, supportFiles);
      const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
      const triangles = view.getUint32(80, true);
      assert.ok(triangles > 0, `"${title}" produced an empty STL`);

      const bounds = stlBounds(stl);
      assert.ok(bounds.maxX - bounds.minX > 0, `"${title}" STL has zero width`);
      assert.ok(bounds.maxY - bounds.minY > 0, `"${title}" STL has zero depth`);
      assert.ok(bounds.maxZ - bounds.minZ > 0, `"${title}" STL has zero height`);
    }
  });
});
