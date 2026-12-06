import type { Pool } from 'pg';
import { BadRequestError, NotFoundError } from '../errors';
import type { CadStoredFormat } from '../services/cadValidation';

const MAX_CAD_ASSET_ID = 2147483647;
const MAX_FILENAME_LENGTH = 255;

const CAD_ASSET_META_COLUMNS = `
  cad_asset_id, project_id, original_filename, source_format, stored_format,
  triangle_count, bbox_min_x, bbox_min_y, bbox_min_z,
  bbox_max_x, bbox_max_y, bbox_max_z, size_x, size_y, size_z,
  octet_length(data) AS byte_length, created_at`;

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
  created_at: Date;
}

interface CadAssetBinaryRow {
  cad_asset_id: number;
  project_id: number;
  stored_format: CadStoredFormat;
  data: Buffer;
}

function isLoneSurrogateAt(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    return next < 0xdc00 || next > 0xdfff;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = index > 0 ? value.charCodeAt(index - 1) : 0;
    return prev < 0xd800 || prev > 0xdbff;
  }
  return false;
}

function validateOriginalFilename(rawFilename: string): string {
  const filename = rawFilename.trim();
  if (filename.length < 1 || filename.length > MAX_FILENAME_LENGTH) {
    throw new BadRequestError('Filename must be between 1 and 255 characters');
  }
  for (const [index] of Array.from({ length: filename.length }).entries()) {
    const code = filename.charCodeAt(index);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      isLoneSurrogateAt(filename, index)
    ) {
      throw new BadRequestError('Filename contains invalid characters');
    }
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

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async listForProject(projectId: number): Promise<CadAssetMeta[]> {
    const result = await this.pool.query<CadAssetMetaRow>(
      `SELECT ${CAD_ASSET_META_COLUMNS}
       FROM cad_assets
       WHERE project_id = $1
       ORDER BY created_at DESC, cad_asset_id DESC`,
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
    try {
      const result = await this.pool.query<CadAssetMetaRow>(
        `INSERT INTO cad_assets (
           project_id, original_filename, source_format, stored_format, mime_type,
           triangle_count, bbox_min_x, bbox_min_y, bbox_min_z,
           bbox_max_x, bbox_max_y, bbox_max_z, size_x, size_y, size_z, data
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING ${CAD_ASSET_META_COLUMNS}`,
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
      `SELECT ${CAD_ASSET_META_COLUMNS}
       FROM cad_assets
       WHERE project_id = $1 AND cad_asset_id IN (${placeholders.join(', ')})`,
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
}
