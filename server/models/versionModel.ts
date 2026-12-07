import type { Pool, PoolClient } from 'pg';
import { BadRequestError, ConflictError, NotFoundError } from '../errors';
import type { CadStoredFormat } from '../services/cadValidation';
import { ScadParser, type CadAssetReference } from '../services/scadParser';
import { DEFAULT_STORAGE_QUOTAS, type StorageQuotas } from './storageQuotas';
import { containsLoneSurrogate } from './textValidation';

type VersionSource =
  | 'lithophane'
  | 'ai'
  | 'manual'
  | 'restore'
  | 'remix'
  | 'image_edit'
  | 'blank'
  | 'cad_import';

interface VersionSummary {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: VersionSource;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
}

interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
}

interface VersionCadAssetLink {
  cadAssetId: number;
  filename: string;
  storedFormat: CadStoredFormat;
}

interface CreateVersionInput {
  projectId: number;
  parentVersionId: number | null;
  scadCode: string;
  source: VersionSource;
  prompt: string | null;
  referenceImageIds?: number[];
  thumbnailPng?: Buffer | null;
}

const MAX_IMAGE_ID = 2147483647;
const MAX_ANCESTOR_HOPS = 20;
const MAX_SCAD_CODE_BYTES = 256 * 1024;

interface VersionSummaryRow {
  version_id: number;
  version_number: number;
  parent_version_id: number | null;
  source: VersionSource;
  prompt: string | null;
  has_thumbnail: boolean;
  created_at: Date;
}

interface VersionDetailRow extends VersionSummaryRow {
  scad_code: string;
}

interface VersionImageRow {
  image_id: number;
  role: 'geometry' | 'reference';
}

interface VersionCadAssetRow {
  cad_asset_id: number;
  stored_format: CadStoredFormat;
}

const VERSION_SUMMARY_COLUMNS = `
  version_id, version_number, parent_version_id, source, prompt,
  (thumbnail_png IS NOT NULL) AS has_thumbnail, created_at`;

function dedupeReferenceImageIds(rawIds: number[] | undefined): number[] {
  if (rawIds === undefined) {
    return [];
  }
  const uniqueIds: number[] = [];
  for (const imageId of rawIds) {
    if (!Number.isInteger(imageId) || imageId < 1 || imageId > MAX_IMAGE_ID) {
      throw new BadRequestError(`Image ${imageId} does not belong to this project`);
    }
    if (!uniqueIds.includes(imageId)) {
      uniqueIds.push(imageId);
    }
  }
  return uniqueIds;
}

function toVersionSummary(row: VersionSummaryRow): VersionSummary {
  return {
    versionId: Number(row.version_id),
    versionNumber: Number(row.version_number),
    parentVersionId: row.parent_version_id === null ? null : Number(row.parent_version_id),
    source: row.source,
    prompt: row.prompt,
    hasThumbnail: row.has_thumbnail,
    createdAt: row.created_at.toISOString(),
  };
}

interface AncestorPromptRow {
  version_id: number;
  parent_version_id: number | null;
  source: VersionSource;
  prompt: string | null;
}

interface ThumbnailRecord {
  projectId: number;
  thumbnailPng: Buffer | null;
}

export interface VersionDetail extends VersionSummary {
  scadCode: string;
  images: VersionImageLink[];
  cadAssets: VersionCadAssetLink[];
}

export class VersionModel {
  private pool: Pool;
  private scadParser: ScadParser;
  private quotas: StorageQuotas;

  constructor(pool: Pool, scadParser: ScadParser, quotas?: StorageQuotas) {
    this.pool = pool;
    this.scadParser = scadParser;
    this.quotas = quotas === undefined ? DEFAULT_STORAGE_QUOTAS : quotas;
  }

  async listForProject(projectId: number): Promise<VersionSummary[]> {
    const result = await this.pool.query<VersionSummaryRow>(
      `SELECT ${VERSION_SUMMARY_COLUMNS}
       FROM versions
       WHERE project_id = $1
       ORDER BY version_number DESC`,
      [projectId],
    );
    const versions: VersionSummary[] = [];
    for (const row of result.rows) {
      versions.push(toVersionSummary(row));
    }
    return versions;
  }

  async getById(projectId: number, versionId: number): Promise<VersionDetail> {
    const result = await this.pool.query<VersionDetailRow>(
      `SELECT ${VERSION_SUMMARY_COLUMNS}, scad_code
       FROM versions
       WHERE version_id = $1 AND project_id = $2`,
      [versionId, projectId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Version not found');
    }
    return this.toDetail(result.rows[0]);
  }

  async existsInProject(projectId: number, versionId: number): Promise<void> {
    const result = await this.pool.query(
      'SELECT 1 FROM versions WHERE version_id = $1 AND project_id = $2',
      [versionId, projectId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError('Version not found');
    }
  }

  async getLatest(projectId: number): Promise<VersionDetail> {
    const result = await this.pool.query<VersionDetailRow>(
      `SELECT ${VERSION_SUMMARY_COLUMNS}, scad_code
       FROM versions
       WHERE project_id = $1
       ORDER BY version_number DESC
       LIMIT 1`,
      [projectId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Version not found');
    }
    return this.toDetail(result.rows[0]);
  }

  async create(input: CreateVersionInput): Promise<VersionDetail> {
    return this.insertVersion(input);
  }

  // Inserts the starter version for a brand-new project inside a transaction
  // opened by the caller (ProjectModel.create) so the projects row and version
  // 1 commit atomically. The caller reads the full detail only after COMMIT:
  // another pool client could not see the uncommitted row mid-transaction.
  async createStarterVersion(db: PoolClient, projectId: number, scadCode: string): Promise<void> {
    const geometryImageIds = this.scadParser.extractGeometryImageIds(scadCode);
    const geometryCadAssets = this.scadParser.extractGeometryCadAssets(scadCode);
    await this.insertVersionRows(
      db,
      {
        projectId,
        parentVersionId: null,
        scadCode,
        source: 'blank',
        prompt: null,
      },
      geometryImageIds,
      [],
      geometryCadAssets,
    );
  }

  async restore(projectId: number, versionId: number): Promise<VersionDetail> {
    // Restoring must carry the source thumbnail over: the restored version has
    // identical scadCode, so the client never re-captures a mesh for it and
    // hasThumbnail would silently regress to false on Dashboard and Explore.
    const sourceResult = await this.pool.query<{ scad_code: string; thumbnail_png: Buffer | null }>(
      'SELECT scad_code, thumbnail_png FROM versions WHERE version_id = $1 AND project_id = $2',
      [versionId, projectId],
    );
    if (sourceResult.rows.length === 0) {
      throw new NotFoundError('Version not found');
    }
    const sourceVersion = sourceResult.rows[0];
    return this.insertVersion({
      projectId,
      parentVersionId: versionId,
      scadCode: sourceVersion.scad_code,
      source: 'restore',
      prompt: null,
      thumbnailPng: sourceVersion.thumbnail_png,
    });
  }

  async setThumbnail(projectId: number, versionId: number, pngBuffer: Buffer): Promise<void> {
    const result = await this.pool.query(
      'UPDATE versions SET thumbnail_png = $1 WHERE version_id = $2 AND project_id = $3',
      [pngBuffer, versionId, projectId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError('Version not found');
    }
  }

  async getThumbnailRecord(versionId: number): Promise<ThumbnailRecord | null> {
    const result = await this.pool.query<{ project_id: number; thumbnail_png: Buffer | null }>(
      'SELECT project_id, thumbnail_png FROM versions WHERE version_id = $1',
      [versionId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    const row = result.rows[0];
    return {
      projectId: Number(row.project_id),
      thumbnailPng: row.thumbnail_png,
    };
  }

  async getAncestorPrompts(
    projectId: number,
    startVersionId: number,
    limit: number,
  ): Promise<string[]> {
    if (limit <= 0) {
      return [];
    }
    const result = await this.pool.query<AncestorPromptRow>(
      'SELECT version_id, parent_version_id, source, prompt FROM versions WHERE project_id = $1',
      [projectId],
    );
    const byId = new Map<number, AncestorPromptRow>();
    for (const row of result.rows) {
      byId.set(Number(row.version_id), row);
    }

    const visited = new Set<number>();
    const prompts: string[] = [];
    let currentVersionId: number | null = startVersionId;

    while (
      currentVersionId !== null &&
      visited.size < MAX_ANCESTOR_HOPS &&
      prompts.length < limit
    ) {
      if (visited.has(currentVersionId)) {
        break;
      }
      visited.add(currentVersionId);

      const row = byId.get(currentVersionId);
      if (row === undefined) {
        break;
      }

      if (row.source !== 'restore' && row.source !== 'blank' && row.prompt !== null) {
        const trimmed = row.prompt.trim();
        if (trimmed.length > 0) {
          prompts.push(trimmed);
        }
      }
      currentVersionId = row.parent_version_id === null ? null : Number(row.parent_version_id);
    }

    prompts.reverse();
    return prompts;
  }

  private async toDetail(row: VersionDetailRow): Promise<VersionDetail> {
    const imageResult = await this.pool.query<VersionImageRow>(
      'SELECT image_id, role FROM version_images WHERE version_id = $1 ORDER BY role, image_id',
      [row.version_id],
    );
    const images: VersionImageLink[] = [];
    for (const imageRow of imageResult.rows) {
      images.push({ imageId: Number(imageRow.image_id), role: imageRow.role });
    }

    const cadAssetResult = await this.pool.query<VersionCadAssetRow>(
      `SELECT vca.cad_asset_id, ca.stored_format
       FROM version_cad_assets vca
       JOIN cad_assets ca ON ca.cad_asset_id = vca.cad_asset_id
       WHERE vca.version_id = $1
       ORDER BY vca.cad_asset_id`,
      [row.version_id],
    );
    const cadAssets: VersionCadAssetLink[] = [];
    for (const cadRow of cadAssetResult.rows) {
      const cadAssetId = Number(cadRow.cad_asset_id);
      cadAssets.push({
        cadAssetId,
        filename: `cad_${cadAssetId}.${cadRow.stored_format}`,
        storedFormat: cadRow.stored_format,
      });
    }

    return { ...toVersionSummary(row), scadCode: row.scad_code, images, cadAssets };
  }

  private async insertVersion(input: CreateVersionInput): Promise<VersionDetail> {
    if (input.scadCode.trim().length === 0) {
      throw new BadRequestError('scadCode must not be empty');
    }
    if (Buffer.byteLength(input.scadCode, 'utf8') > MAX_SCAD_CODE_BYTES) {
      throw new BadRequestError('scadCode must be at most 256 KB');
    }
    if (input.scadCode.includes('\u0000')) {
      throw new BadRequestError('scadCode must not contain NUL characters');
    }
    if (containsLoneSurrogate(input.scadCode)) {
      throw new BadRequestError('scadCode contains invalid characters');
    }
    if (input.prompt !== null && input.prompt.includes('\u0000')) {
      throw new BadRequestError('Prompt must not contain NUL characters');
    }
    if (input.prompt !== null && containsLoneSurrogate(input.prompt)) {
      throw new BadRequestError('Prompt contains invalid characters');
    }

    const geometryImageIds = this.scadParser.extractGeometryImageIds(input.scadCode);
    const referenceImageIds = dedupeReferenceImageIds(input.referenceImageIds);
    const geometryCadAssets = this.scadParser.extractGeometryCadAssets(input.scadCode);
    const client = await this.pool.connect();
    let versionId: number;
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      versionId = await this.insertVersionRows(
        client,
        input,
        geometryImageIds,
        referenceImageIds,
        geometryCadAssets,
      );
      await client.query('COMMIT');
    } catch (err) {
      // A failing ROLLBACK must not mask the original error; hand it to
      // client.release so the pool destroys the poisoned connection.
      try {
        await client.query('ROLLBACK');
      } catch (rollbackFailure) {
        if (rollbackFailure instanceof Error) {
          releaseError = rollbackFailure;
        }
      }
      throw err;
    } finally {
      client.release(releaseError);
    }
    return this.getById(input.projectId, versionId);
  }

  // Concurrent saves on one project serialize here: locking the project row
  // before reading MAX(version_number) removes the TOCTOU race that used to
  // violate versions_project_id_version_number_key under parallel requests.
  private async insertVersionRows(
    db: PoolClient,
    input: CreateVersionInput,
    geometryImageIds: number[],
    referenceImageIds: number[],
    geometryCadAssets: CadAssetReference[],
  ): Promise<number> {
    const lockedProject = await db.query<{ project_id: number }>(
      'SELECT project_id FROM projects WHERE project_id = $1 FOR UPDATE',
      [input.projectId],
    );
    if (lockedProject.rows.length === 0) {
      throw new NotFoundError('Project not found');
    }

    const versionCountResult = await db.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM versions WHERE project_id = $1',
      [input.projectId],
    );
    if (Number(versionCountResult.rows[0].count) >= this.quotas.maxVersionsPerProject) {
      throw new ConflictError(
        `Version limit reached (maximum ${this.quotas.maxVersionsPerProject} versions per project)`,
      );
    }

    const allImageIds: number[] = [];
    for (const imageId of geometryImageIds) {
      if (!allImageIds.includes(imageId)) {
        allImageIds.push(imageId);
      }
    }
    for (const imageId of referenceImageIds) {
      if (!allImageIds.includes(imageId)) {
        allImageIds.push(imageId);
      }
    }
    await this.assertImagesBelongToProject(db, input.projectId, allImageIds);
    await this.assertCadAssetsBelongToProject(db, input.projectId, geometryCadAssets);

    if (input.parentVersionId !== null) {
      await this.assertParentVersionBelongsToProject(db, input.projectId, input.parentVersionId);
    }

    let parentVersionId = input.parentVersionId;
    if (parentVersionId === null) {
      const latestResult = await db.query<{ version_id: number }>(
        'SELECT version_id FROM versions WHERE project_id = $1 ORDER BY version_number DESC LIMIT 1',
        [input.projectId],
      );
      parentVersionId =
        latestResult.rows.length === 0 ? null : Number(latestResult.rows[0].version_id);
    }

    const maxResult = await db.query<{ max_version_number: number }>(
      'SELECT COALESCE(MAX(version_number), 0) AS max_version_number FROM versions WHERE project_id = $1',
      [input.projectId],
    );
    const versionNumber = Number(maxResult.rows[0].max_version_number) + 1;

    const thumbnailPng = input.thumbnailPng === undefined ? null : input.thumbnailPng;
    const inserted = await db.query<{ version_id: number }>(
      `INSERT INTO versions (project_id, parent_version_id, version_number, scad_code, source, prompt, thumbnail_png)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING version_id`,
      [
        input.projectId,
        parentVersionId,
        versionNumber,
        input.scadCode,
        input.source,
        input.prompt,
        thumbnailPng,
      ],
    );
    const versionId = Number(inserted.rows[0].version_id);

    for (const imageId of geometryImageIds) {
      await db.query(
        'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
        [versionId, imageId, 'geometry'],
      );
    }
    for (const imageId of referenceImageIds) {
      await db.query(
        'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
        [versionId, imageId, 'reference'],
      );
    }
    for (const cadAsset of geometryCadAssets) {
      await db.query(
        'INSERT INTO version_cad_assets (version_id, cad_asset_id) VALUES ($1, $2)',
        [versionId, cadAsset.cadAssetId],
      );
    }

    await db.query(
      'UPDATE projects SET updated_at = now() WHERE project_id = $1',
      [input.projectId],
    );
    return versionId;
  }

  private async assertParentVersionBelongsToProject(
    db: PoolClient,
    projectId: number,
    parentVersionId: number,
  ): Promise<void> {
    const result = await db.query<{ version_id: number }>(
      'SELECT version_id FROM versions WHERE version_id = $1 AND project_id = $2',
      [parentVersionId, projectId],
    );
    if (result.rows.length === 0) {
      throw new BadRequestError('parentVersionId does not belong to this project');
    }
  }

  private async assertImagesBelongToProject(
    db: PoolClient,
    projectId: number,
    imageIds: number[],
  ): Promise<void> {
    if (imageIds.length === 0) {
      return;
    }
    const result = await db.query<{ image_id: number }>(
      'SELECT image_id FROM images WHERE project_id = $1',
      [projectId],
    );
    const projectImageIds = new Set<number>();
    for (const row of result.rows) {
      projectImageIds.add(row.image_id);
    }
    for (const imageId of imageIds) {
      if (!projectImageIds.has(imageId)) {
        throw new BadRequestError(`Image ${imageId} does not belong to this project`);
      }
    }
  }

  private async assertCadAssetsBelongToProject(
    db: PoolClient,
    projectId: number,
    cadAssetRefs: CadAssetReference[],
  ): Promise<void> {
    if (cadAssetRefs.length === 0) {
      return;
    }
    const result = await db.query<{ cad_asset_id: number; stored_format: CadStoredFormat }>(
      'SELECT cad_asset_id, stored_format FROM cad_assets WHERE project_id = $1',
      [projectId],
    );
    const projectCadAssets = new Map<number, CadStoredFormat>();
    for (const row of result.rows) {
      projectCadAssets.set(Number(row.cad_asset_id), row.stored_format);
    }
    for (const ref of cadAssetRefs) {
      const storedFormat = projectCadAssets.get(ref.cadAssetId);
      if (storedFormat === undefined || storedFormat !== ref.extension) {
        throw new BadRequestError(
          `CAD asset cad_${ref.cadAssetId}.${ref.extension} not found in this project`,
        );
      }
    }
  }
}
