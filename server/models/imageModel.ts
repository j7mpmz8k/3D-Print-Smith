import type { Pool } from 'pg';
import { BadRequestError, ConflictError, NotFoundError } from '../errors';
import type { ImageMimeType } from '../services/imageHeader';
import {
  assertUserStorageQuota,
  DEFAULT_STORAGE_QUOTAS,
  type StorageQuotas,
} from './storageQuotas';

interface ImageMeta {
  imageId: number;
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  url: string;
  createdAt: string;
}

interface CreateImageInput {
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  data: Buffer;
}

interface ImageBinary {
  imageId: number;
  projectId: number;
  mimeType: ImageMimeType;
  data: Buffer;
}

interface ProjectImageData {
  imageId: number;
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  url: string;
  createdAt: string;
  data: Buffer;
}

interface ImageMetaRow {
  image_id: number;
  project_id: number;
  derived_from_image_id: number | null;
  original_filename: string;
  mime_type: ImageMimeType;
  width: number;
  height: number;
  created_at: Date;
}

interface ProjectImageRow extends ImageMetaRow {
  data: Buffer;
}

interface ImageBinaryRow {
  image_id: number;
  project_id: number;
  mime_type: ImageMimeType;
  data: Buffer;
}

const MAX_IMAGE_ID = 2147483647;

const IMAGE_META_COLUMNS = `
  image_id, project_id, derived_from_image_id, original_filename,
  mime_type, width, height, created_at`;

function toImageMeta(row: ImageMetaRow): ImageMeta {
  const imageId = Number(row.image_id);
  return {
    imageId,
    projectId: Number(row.project_id),
    derivedFromImageId:
      row.derived_from_image_id === null ? null : Number(row.derived_from_image_id),
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    width: Number(row.width),
    height: Number(row.height),
    url: `/api/images/${imageId}`,
    createdAt: row.created_at.toISOString(),
  };
}

function toProjectImageData(row: ProjectImageRow): ProjectImageData {
  return {
    ...toImageMeta(row),
    data: row.data,
  };
}

function isVersionImageForeignKeyViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  if (err.code !== '23503') {
    return false;
  }
  if ('constraint' in err && err.constraint !== undefined) {
    return err.constraint === 'version_images_image_id_fkey';
  }
  return true;
}

export class ImageModel {
  private pool: Pool;
  private quotas: StorageQuotas;

  constructor(pool: Pool, quotas?: StorageQuotas) {
    this.pool = pool;
    this.quotas = quotas === undefined ? DEFAULT_STORAGE_QUOTAS : quotas;
  }

  async listForProject(projectId: number): Promise<ImageMeta[]> {
    const result = await this.pool.query<ImageMetaRow>(
      `SELECT ${IMAGE_META_COLUMNS}
       FROM images
       WHERE project_id = $1
       ORDER BY created_at DESC, image_id DESC`,
      [projectId],
    );
    const images: ImageMeta[] = [];
    for (const row of result.rows) {
      images.push(toImageMeta(row));
    }
    return images;
  }

  async create(input: CreateImageInput): Promise<ImageMeta> {
    const ownerResult = await this.pool.query<{ owner_user_id: number }>(
      'SELECT owner_user_id FROM projects WHERE project_id = $1',
      [input.projectId],
    );
    if (ownerResult.rows.length === 0) {
      throw new NotFoundError('Project not found');
    }
    const ownerUserId = Number(ownerResult.rows[0].owner_user_id);

    const countResult = await this.pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM images WHERE project_id = $1',
      [input.projectId],
    );
    if (Number(countResult.rows[0].count) >= this.quotas.maxImagesPerProject) {
      throw new ConflictError(
        `Image limit reached (maximum ${this.quotas.maxImagesPerProject} images per project)`,
      );
    }

    await assertUserStorageQuota(
      this.pool,
      ownerUserId,
      input.data.byteLength,
      this.quotas.maxUserStorageBytes,
    );

    const result = await this.pool.query<ImageMetaRow>(
      `INSERT INTO images
         (project_id, derived_from_image_id, original_filename, mime_type, width, height, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${IMAGE_META_COLUMNS}`,
      [
        input.projectId,
        input.derivedFromImageId,
        input.originalFilename,
        input.mimeType,
        input.width,
        input.height,
        input.data,
      ],
    );
    return toImageMeta(result.rows[0]);
  }

  async getProjectIdById(imageId: number): Promise<number> {
    const result = await this.pool.query<{ project_id: number }>(
      'SELECT project_id FROM images WHERE image_id = $1',
      [imageId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Image not found');
    }
    return Number(result.rows[0].project_id);
  }

  async getBinaryById(imageId: number): Promise<ImageBinary> {
    const result = await this.pool.query<ImageBinaryRow>(
      'SELECT image_id, project_id, mime_type, data FROM images WHERE image_id = $1',
      [imageId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Image not found');
    }
    const row = result.rows[0];
    return {
      imageId: Number(row.image_id),
      projectId: Number(row.project_id),
      mimeType: row.mime_type,
      data: row.data,
    };
  }

  async existsInProject(imageId: number, projectId: number): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM images WHERE image_id = $1 AND project_id = $2',
      [imageId, projectId],
    );
    return result.rows.length > 0;
  }

  async getForProjectByIds(projectId: number, imageIds: number[]): Promise<ProjectImageData[]> {
    if (imageIds.length === 0) {
      return [];
    }

    const uniqueIds: number[] = [];
    for (const imageId of imageIds) {
      if (!Number.isInteger(imageId) || imageId < 1 || imageId > MAX_IMAGE_ID) {
        throw new BadRequestError(`Image ${imageId} does not belong to this project`);
      }
      if (!uniqueIds.includes(imageId)) {
        uniqueIds.push(imageId);
      }
    }

    const placeholders: string[] = [];
    const params: number[] = [projectId];
    for (const imageId of uniqueIds) {
      params.push(imageId);
      placeholders.push(`$${params.length}`);
    }

    const result = await this.pool.query<ProjectImageRow>(
      `SELECT ${IMAGE_META_COLUMNS}, data
       FROM images
       WHERE project_id = $1 AND image_id IN (${placeholders.join(', ')})`,
      params,
    );

    const byId = new Map<number, ProjectImageData>();
    for (const row of result.rows) {
      const item = toProjectImageData(row);
      byId.set(item.imageId, item);
    }

    const ordered: ProjectImageData[] = [];
    for (const imageId of uniqueIds) {
      const found = byId.get(imageId);
      if (found === undefined) {
        throw new BadRequestError(`Image ${imageId} does not belong to this project`);
      }
      ordered.push(found);
    }
    return ordered;
  }

  async delete(imageId: number, projectId: number): Promise<void> {
    const referenced = await this.pool.query(
      'SELECT 1 FROM version_images WHERE image_id = $1 LIMIT 1',
      [imageId],
    );
    if (referenced.rows.length > 0) {
      throw new ConflictError(
        'This image is referenced by a saved version and cannot be deleted',
      );
    }

    let rowCount: number | null;
    try {
      const result = await this.pool.query(
        'DELETE FROM images WHERE image_id = $1 AND project_id = $2',
        [imageId, projectId],
      );
      rowCount = result.rowCount;
    } catch (err) {
      if (isVersionImageForeignKeyViolation(err)) {
        throw new ConflictError(
          'This image is referenced by a saved version and cannot be deleted',
        );
      }
      throw err;
    }

    if (rowCount === 0) {
      throw new NotFoundError('Image not found');
    }
  }
}