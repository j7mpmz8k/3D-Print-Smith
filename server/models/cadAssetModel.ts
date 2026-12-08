import type { Pool } from 'pg';
import { BadRequestError, ConflictError, NotFoundError } from '../errors';
import type { CadStoredFormat } from '../services/cadValidation';
import {
  assertUserStorageQuota,
  DEFAULT_STORAGE_QUOTAS,
  type StorageQuotas,
} from './storageQuotas';
import { containsForbiddenCharacter } from './textValidation';

const MAX_CAD_ASSET_ID = 2147483647;
const MAX_FILENAME_LENGTH = 255;

const CAD_ASSET_META_SELECT_COLUMNS = `
  ca.cad_asset_id, ca.project_id, ca.original_filename, ca.source_format, ca.stored_format,
  ca.triangle_count, ca.bbox_min_x, ca.bbox_min_y, ca.bbox_min_z,
  ca.bbox_max_x, ca.bbox_max_y, ca.bbox_max_z, ca.size_x, ca.size_y, ca.size_z,
  octet_length(ca.data) AS byte_length,
  (
    ca.thumbnail IS NOT NULL
    OR EXISTS (
      SELECT 1
      FROM version_cad_assets vca
      JOIN versions v ON v.version_id = vca.version_id
      WHERE vca.cad_asset_id = ca.cad_asset_id
        AND v.thumbnail_png IS NOT NULL
    )
  ) AS has_thumbnail,
  ca.created_at`;

const CAD_ASSET_META_RETURNING_COLUMNS = `
  cad_asset_id, project_id, original_filename, source_format, stored_format,
  triangle_count, bbox_min_x, bbox_min_y, bbox_min_z,
  bbox_max_x, bbox_max_y, bbox_max_z, size_x, size_y, size_z,
  octet_length(data) AS byte_length,
  (thumbnail IS NOT NULL) AS has_thumbnail,
  created_at`;

interface CreateCadAssetInput {
  projectId: number;
  originalFilename: string;
  sourceFormat: string;
  storedFormat: CadStoredFormat;
  mimeType: string;
  triangleCount: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  data: Buffer;
}

interface CadAssetMetaRow {
  cad_asset_id: number;
  project_id: number;
  original_filename: string;
  source_format: string;
  stored_format: CadStoredFormat;
  triangle_count: number;
  bbox_min_x: number;
  bbox_min_y: number;
  bbox_min_z: number;
  bbox_max_x: number;
  bbox_max_y: number;
  bbox_max_z: number;
  size_x: number;
  size_y: number;
  size_z: number;
  byte_length: number;
  has_thumbnail: boolean;
  created_at: Date;
}

interface CadAssetBinaryRow {
  cad_asset_id: number;
  project_id: number;
  stored_format: CadStoredFormat;
  data: Buffer;
}

function validateOriginalFilename(rawFilename: string): string {
  const filename = rawFilename.trim();
  if (filename.length < 1 || filename.length > MAX_FILENAME_LENGTH) {
    throw new BadRequestError('Filename must be between 1 and 255 characters');
  }
  if (containsForbiddenCharacter(filename)) {
    throw new BadRequestError('Filename contains invalid characters');
  }
  return filename;
}

function toCadAssetMeta(row: CadAssetMetaRow): CadAssetMeta {
  const cadAssetId = Number(row.cad_asset_id);
  return {
    cadAssetId,
    projectId: Number(row.project_id),
    filename: `cad_${cadAssetId}.${row.stored_format}`,
    originalFilename: row.original_filename,
    sourceFormat: row.source_format,
    storedFormat: row.stored_format,
    triangleCount: Number(row.triangle_count),
    sizeX: Number(row.size_x),
    sizeY: Number(row.size_y),
    sizeZ: Number(row.size_z),
    bboxMinX: Number(row.bbox_min_x),
    bboxMinY: Number(row.bbox_min_y),
    bboxMinZ: Number(row.bbox_min_z),
    bboxMaxX: Number(row.bbox_max_x),
    bboxMaxY: Number(row.bbox_max_y),
    bboxMaxZ: Number(row.bbox_max_z),
    byteLength: Number(row.byte_length),
    hasThumbnail: row.has_thumbnail,
    createdAt: row.created_at.toISOString(),
  };
}

function isProjectForeignKeyViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  if (err.code !== '23503') {
    return false;
  }
  if ('constraint' in err && err.constraint !== undefined) {
    return err.constraint === 'cad_assets_project_id_fkey';
  }
  return true;
}

function isVersionCadAssetForeignKeyViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  if (err.code !== '23503') {
    return false;
  }
  if ('constraint' in err && err.constraint !== undefined) {
    return err.constraint === 'version_cad_assets_cad_asset_id_fkey';
  }
  return true;
}

interface CadAssetMeta {
  cadAssetId: number;
  projectId: number;
  filename: string;
  originalFilename: string;
  sourceFormat: string;
  storedFormat: CadStoredFormat;
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  byteLength: number;
  hasThumbnail: boolean;
  createdAt: string;
}

interface CadAssetBinary {
  cadAssetId: number;
  projectId: number;
  storedFormat: CadStoredFormat;
  data: Buffer;
}

export class CadAssetModel {
  private pool: Pool;
  private quotas: StorageQuotas;

  constructor(pool: Pool, quotas?: StorageQuotas) {
    this.pool = pool;
    this.quotas = quotas === undefined ? DEFAULT_STORAGE_QUOTAS : quotas;
  }

  async listForProject(projectId: number): Promise<CadAssetMeta[]> {
    const result = await this.pool.query<CadAssetMetaRow>(
      `SELECT ${CAD_ASSET_META_SELECT_COLUMNS}
       FROM cad_assets ca
       WHERE ca.project_id = $1
       ORDER BY ca.created_at DESC, ca.cad_asset_id DESC`,
      [projectId],
    );
    const cadAssets: CadAssetMeta[] = [];
    for (const row of result.rows) {
      cadAssets.push(toCadAssetMeta(row));
    }
    return cadAssets;
  }

  async create(input: CreateCadAssetInput): Promise<CadAssetMeta> {
    const originalFilename = validateOriginalFilename(input.originalFilename);
    const ownerResult = await this.pool.query<{ owner_user_id: number }>(
      'SELECT owner_user_id FROM projects WHERE project_id = $1',
      [input.projectId],
    );
    if (ownerResult.rows.length === 0) {
      throw new NotFoundError('Project not found');
    }
    const ownerUserId = Number(ownerResult.rows[0].owner_user_id);

    const countResult = await this.pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM cad_assets WHERE project_id = $1',
      [input.projectId],
    );
    if (Number(countResult.rows[0].count) >= this.quotas.maxCadAssetsPerProject) {
      throw new ConflictError(
        `CAD asset limit reached (maximum ${this.quotas.maxCadAssetsPerProject} CAD assets per project)`,
      );
    }

    await assertUserStorageQuota(
      this.pool,
      ownerUserId,
      input.data.byteLength,
      this.quotas.maxUserStorageBytes,
    );

    try {
      const result = await this.pool.query<CadAssetMetaRow>(
        `INSERT INTO cad_assets (
           project_id, original_filename, source_format, stored_format, mime_type,
           triangle_count, bbox_min_x, bbox_min_y, bbox_min_z,
           bbox_max_x, bbox_max_y, bbox_max_z, size_x, size_y, size_z, data
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING ${CAD_ASSET_META_RETURNING_COLUMNS}`,
        [
          input.projectId,
          originalFilename,
          input.sourceFormat,
          input.storedFormat,
          input.mimeType,
          input.triangleCount,
          input.bboxMinX,
          input.bboxMinY,
          input.bboxMinZ,
          input.bboxMaxX,
          input.bboxMaxY,
          input.bboxMaxZ,
          input.sizeX,
          input.sizeY,
          input.sizeZ,
          input.data,
        ],
      );
      return toCadAssetMeta(result.rows[0]);
    } catch (err) {
      if (isProjectForeignKeyViolation(err)) {
        throw new NotFoundError('Project not found');
      }
      throw err;
    }
  }

  async getProjectIdById(cadAssetId: number): Promise<number> {
    const result = await this.pool.query<{ project_id: number }>(
      'SELECT project_id FROM cad_assets WHERE cad_asset_id = $1',
      [cadAssetId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('CAD asset not found');
    }
    return Number(result.rows[0].project_id);
  }

  async getBinaryById(cadAssetId: number): Promise<CadAssetBinary> {
    const result = await this.pool.query<CadAssetBinaryRow>(
      'SELECT cad_asset_id, project_id, stored_format, data FROM cad_assets WHERE cad_asset_id = $1',
      [cadAssetId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('CAD asset not found');
    }
    const row = result.rows[0];
    return {
      cadAssetId: Number(row.cad_asset_id),
      projectId: Number(row.project_id),
      storedFormat: row.stored_format,
      data: row.data,
    };
  }

  async getForProjectByIds(projectId: number, cadAssetIds: number[]): Promise<CadAssetMeta[]> {
    if (cadAssetIds.length === 0) {
      return [];
    }

    const uniqueIds: number[] = [];
    for (const cadAssetId of cadAssetIds) {
      if (!Number.isInteger(cadAssetId) || cadAssetId < 1 || cadAssetId > MAX_CAD_ASSET_ID) {
        throw new BadRequestError(`CAD asset ${cadAssetId} does not belong to this project`);
      }
      if (!uniqueIds.includes(cadAssetId)) {
        uniqueIds.push(cadAssetId);
      }
    }

    const placeholders: string[] = [];
    const params: number[] = [projectId];
    for (const cadAssetId of uniqueIds) {
      params.push(cadAssetId);
      placeholders.push(`$${params.length}`);
    }

    const result = await this.pool.query<CadAssetMetaRow>(
      `SELECT ${CAD_ASSET_META_SELECT_COLUMNS}
       FROM cad_assets ca
       WHERE ca.project_id = $1 AND ca.cad_asset_id IN (${placeholders.join(', ')})`,
      params,
    );

    const byId = new Map<number, CadAssetMeta>();
    for (const row of result.rows) {
      const item = toCadAssetMeta(row);
      byId.set(item.cadAssetId, item);
    }

    const ordered: CadAssetMeta[] = [];
    for (const cadAssetId of uniqueIds) {
      const found = byId.get(cadAssetId);
      if (found === undefined) {
        throw new BadRequestError(`CAD asset ${cadAssetId} does not belong to this project`);
      }
      ordered.push(found);
    }
    return ordered;
  }

  async getThumbnailById(cadAssetId: number): Promise<Buffer | null> {
    const directResult = await this.pool.query<{ thumbnail: Buffer | null }>(
      'SELECT thumbnail FROM cad_assets WHERE cad_asset_id = $1',
      [cadAssetId],
    );
    if (directResult.rows.length === 0) {
      return null;
    }
    if (directResult.rows[0].thumbnail !== null) {
      return directResult.rows[0].thumbnail;
    }

    const fallbackResult = await this.pool.query<{ thumbnail_png: Buffer }>(
      `SELECT v.thumbnail_png
       FROM version_cad_assets vca
       JOIN versions v ON v.version_id = vca.version_id
       WHERE vca.cad_asset_id = $1
         AND v.thumbnail_png IS NOT NULL
       ORDER BY v.version_number ASC, v.version_id ASC
       LIMIT 1`,
      [cadAssetId],
    );
    if (fallbackResult.rows.length === 0) {
      return null;
    }
    return fallbackResult.rows[0].thumbnail_png;
  }

  async setThumbnail(
    cadAssetId: number,
    ownerUserId: number,
    pngBuffer: Buffer,
  ): Promise<void> {
    const existingResult = await this.pool.query<{ thumb_bytes: number | null }>(
      'SELECT octet_length(thumbnail) AS thumb_bytes FROM cad_assets WHERE cad_asset_id = $1',
      [cadAssetId],
    );
    if (existingResult.rows.length === 0) {
      throw new NotFoundError('CAD asset not found');
    }
    const existingBytes =
      existingResult.rows[0].thumb_bytes === null ? 0 : Number(existingResult.rows[0].thumb_bytes);
    const additionalBytes = Math.max(0, pngBuffer.byteLength - existingBytes);
    if (additionalBytes > 0) {
      await assertUserStorageQuota(
        this.pool,
        ownerUserId,
        additionalBytes,
        this.quotas.maxUserStorageBytes,
      );
    }

    const result = await this.pool.query(
      'UPDATE cad_assets SET thumbnail = $1 WHERE cad_asset_id = $2',
      [pngBuffer, cadAssetId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError('CAD asset not found');
    }
  }

  async delete(cadAssetId: number, projectId: number): Promise<void> {
    const referenced = await this.pool.query(
      'SELECT 1 FROM version_cad_assets WHERE cad_asset_id = $1 LIMIT 1',
      [cadAssetId],
    );
    if (referenced.rows.length > 0) {
      throw new ConflictError(
        'Cannot delete CAD file while it is referenced by a project version',
      );
    }

    let rowCount: number | null;
    try {
      const result = await this.pool.query(
        'DELETE FROM cad_assets WHERE cad_asset_id = $1 AND project_id = $2',
        [cadAssetId, projectId],
      );
      rowCount = result.rowCount;
    } catch (err) {
      if (isVersionCadAssetForeignKeyViolation(err)) {
        throw new ConflictError(
          'Cannot delete CAD file while it is referenced by a project version',
        );
      }
      throw err;
    }

    if (rowCount === 0) {
      throw new NotFoundError('CAD asset not found');
    }
  }

  async deleteById(cadAssetId: number): Promise<void> {
    await this.pool.query('DELETE FROM cad_assets WHERE cad_asset_id = $1', [cadAssetId]);
  }
}
