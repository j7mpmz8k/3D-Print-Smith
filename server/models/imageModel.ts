import type { Pool } from 'pg';
import { NotFoundError } from '../errors';
import type { ImageMimeType } from '../services/imageHeader';

export interface ImageMeta {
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

export interface CreateImageInput {
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  data: Buffer;
}

export interface ImageBinary {
  imageId: number;
  projectId: number;
  mimeType: ImageMimeType;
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

interface ImageBinaryRow {
  image_id: number;
  project_id: number;
  mime_type: ImageMimeType;
  data: Buffer;
}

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

export class ImageModel {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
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
}