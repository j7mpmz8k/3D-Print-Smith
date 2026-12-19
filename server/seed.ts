// Seeds the demo account and its sample public projects (SPEC.md D-20).
// Importing this module never touches the database: the CLI entry only runs
// when the file is executed directly (npm run seed), mirroring migrate.ts,
// so tests can import seedDatabase safely.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { crc32, deflateSync } from 'node:zlib';
import { generateLithophaneScad } from '../client/src/lib/lithophaneGenerator';
import { createPool } from './db';
import { CadAssetModel } from './models/cadAssetModel';
import { ImageModel } from './models/imageModel';
import { ProjectModel, type ProjectPatch } from './models/projectModel';
import { UserModel } from './models/userModel';
import { VersionModel } from './models/versionModel';
import { validateCadBuffer } from './services/cadValidation';
import { ScadParser } from './services/scadParser';

const DEMO_USERNAME = 'demo';
const DEMO_PASSWORD = 'demo-password-123';
const MIN_PRODUCTION_DEMO_PASSWORD_LENGTH = 12;

const MOUNTAIN_TITLE = 'Mountain Sunset Lithophane';
const PHONE_STAND_TITLE = 'Adjustable Phone Stand';
const STORAGE_BOX_TITLE = 'Snap-Fit Storage Box';
const OWL_TITLE = 'Sculpted Owl Figurine';
const OWL_STL_FILENAME = 'owl-figurine.stl';
const OWL_PROMPT =
  'Cute stylized sitting owl figurine sculpture, plump rounded body with sculpted ' +
  'wing feathers, big expressive eyes, flat circular base for 3D printing';

const MOUNTAIN_DESCRIPTION =
  'A backlit lithophane of a mountain silhouette at sunset. The 64x48 ' +
  'grayscale heightmap ships as the project image and the OpenSCAD relief ' +
  'was generated from it with 3DPrintSmith. Slice it upright in white or ' +
  'warm-white filament and hold it in front of a light for the full effect.';
const PHONE_STAND_DESCRIPTION =
  'A parametric desktop phone stand. The back support leans at back_angle ' +
  'and the slot across the base takes any phone up to slot_thickness thick. ' +
  'Tune width, depth and wall_thickness freely; it prints flat on the base ' +
  'with no supports.';
const STORAGE_BOX_DESCRIPTION =
  'A two-part storage box with rounded corners: the tray prints in place ' +
  'and the lid prints upside down beside it, then snaps into the opening. ' +
  'Tune box_width, box_depth, box_height, wall and corner_radius, keeping ' +
  'corner_radius larger than wall.';
const OWL_DESCRIPTION =
  'A watertight organic sitting owl figurine generated via 3D diffusion and ' +
  'stored as a project CAD asset (cad_<id>.stl). Use the scale_factor slider ' +
  'in Customize to resize it cleanly or combine it with OpenSCAD bases and text stamps.';

// ---------------------------------------------------------------------------
// Mountain sunset heightmap: a deterministic 64x48 8-bit grayscale PNG built
// with nothing but node:zlib (deflate + CRC32), depicting dark mountain
// ridges under a bright sky and sun so luminance spans the full 0..255 range
// and surface(invert = true) yields a crisp relief.

const IMG_WIDTH_PX = 64;
const IMG_HEIGHT_PX = 48;
const SUN_CENTER_X = 48;
const SUN_CENTER_Y = 12;
const SUN_RADIUS_PX = 7;

// Ridge profiles as [x, row] anchors (rows grow downward), linearly
// interpolated between anchors: a pixel belongs to a ridge when its row is
// at or below the ridge row. The front ridge is the dark silhouette, the
// back ridge sits higher and prints at mid thickness.
const FRONT_RIDGE_ANCHORS: Array<[number, number]> = [
  [0, 40],
  [12, 24],
  [22, 30],
  [34, 18],
  [46, 34],
  [63, 38],
];
const BACK_RIDGE_ANCHORS: Array<[number, number]> = [
  [0, 30],
  [18, 14],
  [38, 26],
  [63, 20],
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function range(length: number): number[] {
  return Array.from({ length }, (_, index) => index);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, crcInput, crc]);
}

function ridgeRowAt(anchors: Array<[number, number]>, x: number): number {
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  if (x <= first[0]) {
    return first[1];
  }
  if (x >= last[0]) {
    return last[1];
  }
  for (const [index, anchor] of anchors.entries()) {
    if (index === 0) {
      continue;
    }
    const previous = anchors[index - 1];
    if (x <= anchor[0]) {
      const t = (x - previous[0]) / (anchor[0] - previous[0]);
      return previous[1] + (anchor[1] - previous[1]) * t;
    }
  }
  return last[1];
}

function heightmapLuminance(x: number, y: number): number {
  const frontRow = ridgeRowAt(FRONT_RIDGE_ANCHORS, x);
  const backRow = ridgeRowAt(BACK_RIDGE_ANCHORS, x);
  if (y >= frontRow) {
    // The bottom row stays pure black so the luminance range always reaches 0.
    if (y === IMG_HEIGHT_PX - 1) {
      return 0;
    }
    return (x * 13 + y * 7) % 31;
  }
  if (y >= backRow) {
    return 80 + ((x * 11 + y * 5) % 30);
  }
  const sunDx = x - SUN_CENTER_X;
  const sunDy = y - SUN_CENTER_Y;
  if (sunDx * sunDx + sunDy * sunDy <= SUN_RADIUS_PX * SUN_RADIUS_PX) {
    return 255;
  }
  // Sky brightens toward the horizon for a soft sunset glow.
  return 190 + Math.round((y / (IMG_HEIGHT_PX - 1)) * 60);
}

function buildMountainHeightmapPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(IMG_WIDTH_PX, 0);
  ihdr.writeUInt32BE(IMG_HEIGHT_PX, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  const raw = Buffer.alloc(IMG_HEIGHT_PX * (1 + IMG_WIDTH_PX));
  for (const y of range(IMG_HEIGHT_PX)) {
    const rowStart = y * (1 + IMG_WIDTH_PX);
    raw[rowStart] = 0; // filter type: None
    for (const x of range(IMG_WIDTH_PX)) {
      raw[rowStart + 1 + x] = heightmapLuminance(x, y);
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Sample OpenSCAD code for the two parametric projects (built-in primitives
// only, tunables at the top, manifold geometry).

const PHONE_STAND_SCAD = `// Adjustable phone stand.
// A flat base with a slot across it for the phone's bottom edge and a back
// support leaning over the slot. Prints flat on the base with no supports.

// ---- Tunable parameters ----
width = 70;           // stand width across X
depth = 60;           // base footprint depth along Y
back_angle = 70;      // lean of the back support, degrees up from the base
slot_thickness = 12;  // gap the phone's bottom edge fits into
wall_thickness = 3;   // structural thickness of the base and walls

// ---- Derived layout ----
hinge_z = wall_thickness / 2;            // panel root, embedded into the base
panel_hinge_y = depth - wall_thickness;  // hinge line, a wall in from the rear
back_height = depth;                     // length of the leaning panel
slot_rear_y = depth - wall_thickness;    // rear wall front face
slot_front_y = slot_rear_y - slot_thickness;
front_ridge_y = slot_front_y - wall_thickness;

union() {
  // Base plate everything sits on.
  cube([width, depth, wall_thickness]);

  // Rear wall: the back face of the phone slot.
  translate([0, slot_rear_y, 0])
    cube([width, wall_thickness, wall_thickness * 3]);

  // Front ridge: the front face of the phone slot.
  translate([0, front_ridge_y, 0])
    cube([width, wall_thickness, wall_thickness * 2]);

  // Back support: built flat pointing forward from the hinge, then rotated
  // up by back_angle. Rooted half a wall into the base so the union is one
  // solid manifold volume, and hinged a wall in from the rear edge so the
  // tilted panel stays inside the footprint.
  translate([0, panel_hinge_y, hinge_z])
    rotate([-back_angle, 0, 0])
      translate([0, -back_height, 0])
        cube([width, back_height, wall_thickness]);
}
`;

const STORAGE_BOX_SCAD = `// Snap-fit storage box.
// An open tray with rounded vertical corners plus a separate lid whose rim
// snaps into the tray opening. The lid prints upside down beside the tray,
// so one print produces both parts.

// ---- Tunable parameters ----
box_width = 80;       // outer width of the tray
box_depth = 60;       // outer depth of the tray
box_height = 40;      // outer height of the tray
wall = 3;             // wall and floor thickness
corner_radius = 8;    // rounding of the vertical corners (keep > wall)

// ---- Derived layout ----
$fn = 96;                  // facet count for the rounded corners
lid_gap = 6;               // print bed space between tray and lid
lid_rim_height = 8;        // how deep the lid rim reaches into the tray
snap_interference = 0.4;   // rim oversizing that makes the lid snap in place

// A slab with [w, d] footprint, h height and vertically rounded corners,
// spanning [0, w] x [0, d] from the origin.
module rounded_box(w, d, h, r) {
  hull() {
    translate([r, r, 0]) cylinder(h = h, r = r);
    translate([w - r, r, 0]) cylinder(h = h, r = r);
    translate([r, d - r, 0]) cylinder(h = h, r = r);
    translate([w - r, d - r, 0]) cylinder(h = h, r = r);
  }
}

// Tray: outer shell with the cavity cut from above, leaving wall-thick
// sides and floor.
difference() {
  rounded_box(box_width, box_depth, box_height, corner_radius);
  translate([wall, wall, wall])
    rounded_box(box_width - 2 * wall, box_depth - 2 * wall, box_height, corner_radius - wall);
}

// Lid, printed face-down beside the tray with its rim pointing up. The rim
// root overlaps the lid plate by 1 mm so the parts fuse into one manifold
// solid; once flipped over the tray the rim presses into the cavity walls,
// and their slight flex provides the snap action.
translate([box_width + lid_gap, 0, 0]) {
  rounded_box(box_width, box_depth, wall, corner_radius);
  translate([wall - snap_interference, wall - snap_interference, wall - 1])
    rounded_box(
      box_width - 2 * wall + 2 * snap_interference,
      box_depth - 2 * wall + 2 * snap_interference,
      lid_rim_height,
      corner_radius - wall
    );
}
`;

// ---------------------------------------------------------------------------
// Seed steps.

interface UserIdRow {
  user_id: number;
}

interface ProjectIdRow {
  project_id: number;
}

function resolveDemoPassword(): string {
  if (process.env.NODE_ENV !== 'production') {
    return DEMO_PASSWORD;
  }
  const configured = process.env.DEMO_USER_PASSWORD;
  if (configured !== undefined && configured.trim().length > 0) {
    if (
      configured.length < MIN_PRODUCTION_DEMO_PASSWORD_LENGTH ||
      configured === DEMO_PASSWORD
    ) {
      throw new Error(
        `DEMO_USER_PASSWORD in production must be at least ${MIN_PRODUCTION_DEMO_PASSWORD_LENGTH} characters and must not use the default dev password`,
      );
    }
    return configured;
  }
  return randomBytes(24).toString('base64url');
}

async function ensureDemoUser(pool: Pool, userModel: UserModel): Promise<number> {
  const existing = await pool.query<UserIdRow>(
    'SELECT user_id FROM users WHERE username = $1',
    [DEMO_USERNAME],
  );
  if (existing.rows.length > 0) {
    console.log(`User "${DEMO_USERNAME}" already exists.`);
    return Number(existing.rows[0].user_id);
  }
  const password = resolveDemoPassword();
  const user = await userModel.createUser(DEMO_USERNAME, password);
  console.log(`Created user "${DEMO_USERNAME}".`);
  return user.userId;
}

// Creates the public sample project with its description, or recovers a
// partial seed when the project already exists with only starter version 1
// (source = 'blank'). Returns null when version 2+ is already present.
async function createSampleProject(
  pool: Pool,
  projectModel: ProjectModel,
  versionModel: VersionModel,
  demoUserId: number,
  title: string,
  description: string,
): Promise<number | null> {
  const existing = await pool.query<ProjectIdRow>(
    'SELECT project_id FROM projects WHERE owner_user_id = $1 AND title = $2',
    [demoUserId, title],
  );
  if (existing.rows.length > 0) {
    const existingProjectId = Number(existing.rows[0].project_id);
    const versions = await versionModel.listForProject(existingProjectId);
    const hasOnlyStarterBlank =
      versions.length === 1 &&
      versions[0].versionNumber === 1 &&
      versions[0].source === 'blank';
    if (!hasOnlyStarterBlank) {
      console.log(`Skipped "${title}" (already seeded).`);
      return null;
    }
    const patch: ProjectPatch = { title: null, description, visibility: 'public' };
    await projectModel.update(existingProjectId, demoUserId, patch);
    console.log(`Completing partial seed for "${title}".`);
    return existingProjectId;
  }
  const project = await projectModel.create(demoUserId, title);
  const patch: ProjectPatch = { title: null, description, visibility: 'public' };
  await projectModel.update(project.projectId, demoUserId, patch);
  console.log(`Created "${title}".`);
  return project.projectId;
}

async function seedMountainSunset(
  pool: Pool,
  projectModel: ProjectModel,
  imageModel: ImageModel,
  versionModel: VersionModel,
  demoUserId: number,
): Promise<void> {
  const projectId = await createSampleProject(
    pool,
    projectModel,
    versionModel,
    demoUserId,
    MOUNTAIN_TITLE,
    MOUNTAIN_DESCRIPTION,
  );
  if (projectId === null) {
    return;
  }
  const heightmapFilename = 'mountain-sunset-heightmap.png';
  const existingImages = await imageModel.listForProject(projectId);
  let imageId: number | null = null;
  for (const existingImage of existingImages) {
    if (existingImage.originalFilename === heightmapFilename) {
      imageId = existingImage.imageId;
      break;
    }
  }
  if (imageId === null) {
    const heightmapPng = buildMountainHeightmapPng();
    const image = await imageModel.create({
      projectId,
      derivedFromImageId: null,
      originalFilename: heightmapFilename,
      mimeType: 'image/png',
      width: IMG_WIDTH_PX,
      height: IMG_HEIGHT_PX,
      data: heightmapPng,
    });
    imageId = image.imageId;
  }
  // The verified Milestone 2 spike formula (AGENTS.md pitfall #5): pixels map
  // to [0..w-1] x [0..h-1] and invert=true needs the inner z translate, so
  // the relief lands inside [0..max_t] on top of the base cube.
  const scadCode = generateLithophaneScad(imageId, IMG_WIDTH_PX, IMG_HEIGHT_PX, {
    widthMm: 100,
    minThicknessMm: 0.8,
    maxThicknessMm: 3,
    invert: true,
    borderWidthMm: 3,
  });
  await versionModel.create({
    projectId,
    parentVersionId: null,
    scadCode,
    source: 'lithophane',
    prompt: null,
  });
}

async function seedPhoneStand(
  pool: Pool,
  projectModel: ProjectModel,
  versionModel: VersionModel,
  demoUserId: number,
): Promise<void> {
  const projectId = await createSampleProject(
    pool,
    projectModel,
    versionModel,
    demoUserId,
    PHONE_STAND_TITLE,
    PHONE_STAND_DESCRIPTION,
  );
  if (projectId === null) {
    return;
  }
  await versionModel.create({
    projectId,
    parentVersionId: null,
    scadCode: PHONE_STAND_SCAD,
    source: 'manual',
    prompt: null,
  });
}

async function seedStorageBox(
  pool: Pool,
  projectModel: ProjectModel,
  versionModel: VersionModel,
  demoUserId: number,
): Promise<void> {
  const projectId = await createSampleProject(
    pool,
    projectModel,
    versionModel,
    demoUserId,
    STORAGE_BOX_TITLE,
    STORAGE_BOX_DESCRIPTION,
  );
  if (projectId === null) {
    return;
  }
  await versionModel.create({
    projectId,
    parentVersionId: null,
    scadCode: STORAGE_BOX_SCAD,
    source: 'manual',
    prompt: null,
  });
}

function buildOwlWrapperScad(cadAssetId: number): string {
  return (
    '// Organic 3D sculpted owl figurine (watertight binary STL)\n' +
    'scale_factor = 1.0; // [0.25:0.05:3.0]\n' +
    'scale([scale_factor, scale_factor, scale_factor])\n' +
    `  import("cad_${cadAssetId}.stl");\n`
  );
}

async function seedOwlFigurine(
  pool: Pool,
  projectModel: ProjectModel,
  cadAssetModel: CadAssetModel,
  versionModel: VersionModel,
  demoUserId: number,
): Promise<void> {
  const projectId = await createSampleProject(
    pool,
    projectModel,
    versionModel,
    demoUserId,
    OWL_TITLE,
    OWL_DESCRIPTION,
  );
  if (projectId === null) {
    return;
  }

  const existingAssets = await cadAssetModel.listForProject(projectId);
  let cadAssetId: number | null = null;
  for (const existingAsset of existingAssets) {
    if (existingAsset.originalFilename === OWL_STL_FILENAME) {
      cadAssetId = existingAsset.cadAssetId;
      break;
    }
  }
  if (cadAssetId === null) {
    const stlPath = fileURLToPath(new URL('./seedAssets/owl-figurine.stl', import.meta.url));
    const stlData = readFileSync(stlPath);
    const validated = validateCadBuffer(stlData, 'stl');
    const created = await cadAssetModel.create({
      projectId,
      originalFilename: OWL_STL_FILENAME,
      sourceFormat: 'stl',
      storedFormat: 'stl',
      mimeType: validated.mimeType,
      triangleCount: validated.triangleCount,
      bboxMinX: validated.bboxMinX,
      bboxMinY: validated.bboxMinY,
      bboxMinZ: validated.bboxMinZ,
      bboxMaxX: validated.bboxMaxX,
      bboxMaxY: validated.bboxMaxY,
      bboxMaxZ: validated.bboxMaxZ,
      sizeX: validated.sizeX,
      sizeY: validated.sizeY,
      sizeZ: validated.sizeZ,
      data: stlData,
    });
    cadAssetId = created.cadAssetId;
  }

  await versionModel.create({
    projectId,
    parentVersionId: null,
    scadCode: buildOwlWrapperScad(cadAssetId),
    source: 'ai',
    prompt: OWL_PROMPT,
  });
}

async function runCli(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  }
  const pool = createPool(databaseUrl);
  try {
    await seedDatabase(pool);
  } finally {
    await pool.end();
  }
}

/**
 * Seeds the demo user and the four sample public projects. Safe to run any
 * number of times: the demo user is only created when missing, each sample
 * project is skipped once version 2+ exists, and an interrupted seed with only
 * starter version 1 (blank) is completed cleanly.
 */
export async function seedDatabase(pool: Pool): Promise<void> {
  const userModel = new UserModel(pool);
  const scadParser = new ScadParser();
  const versionModel = new VersionModel(pool, scadParser);
  const projectModel = new ProjectModel(pool, versionModel, scadParser);
  const imageModel = new ImageModel(pool);
  const cadAssetModel = new CadAssetModel(pool);

  const demoUserId = await ensureDemoUser(pool, userModel);
  await seedMountainSunset(pool, projectModel, imageModel, versionModel, demoUserId);
  await seedPhoneStand(pool, projectModel, versionModel, demoUserId);
  await seedStorageBox(pool, projectModel, versionModel, demoUserId);
  await seedOwlFigurine(pool, projectModel, cadAssetModel, versionModel, demoUserId);
}

// CLI entry: only runs when this file is executed directly (npm run seed),
// never when it is imported by tests.
const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  await runCli();
}
