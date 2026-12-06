import type { Pool } from 'pg';
import { BadRequestError, NotFoundError } from '../errors';
import { ScadParser } from '../services/scadParser';

export type VersionSource =
  | 'lithophane'
  | 'ai'
  | 'manual'
  | 'restore'
  | 'remix'
  | 'image_edit'
  | 'blank';

export interface VersionSummary {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: VersionSource;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
}

export interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
}

export interface VersionDetail extends VersionSummary {
  scadCode: string;
  images: VersionImageLink[];
}

export interface CreateVersionInput {
  projectId: number;
  parentVersionId: number | null;
  scadCode: string;
  source: VersionSource;
  prompt: string | null;
}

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

const VERSION_SUMMARY_COLUMNS = `
  version_id, version_number, parent_version_id, source, prompt,
  (thumbnail_png IS NOT NULL) AS has_thumbnail, created_at`;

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

export class VersionModel {
  private pool: Pool;
  private scadParser: ScadParser;

  constructor(pool: Pool, scadParser: ScadParser) {
    this.pool = pool;
    this.scadParser = scadParser;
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

  async restore(projectId: number, versionId: number): Promise<VersionDetail> {
    const sourceVersion = await this.getById(projectId, versionId);
    return this.insertVersion({
      projectId,
      parentVersionId: versionId,
      scadCode: sourceVersion.scadCode,
      source: 'restore',
      prompt: null,
    });
  }

  private async toDetail(row: VersionDetailRow): Promise<VersionDetail> {
    const imageResult = await this.pool.query<VersionImageRow>(
      'SELECT image_id, role FROM version_images WHERE version_id = $1',
      [row.version_id],
    );
    const images: VersionImageLink[] = [];
    for (const imageRow of imageResult.rows) {
      images.push({ imageId: Number(imageRow.image_id), role: imageRow.role });
    }
    return { ...toVersionSummary(row), scadCode: row.scad_code, images };
  }

  private async insertVersion(input: CreateVersionInput): Promise<VersionDetail> {
    const imageIds = this.scadParser.extractGeometryImageIds(input.scadCode);
    await this.assertImagesBelongToProject(input.projectId, imageIds);

    const maxResult = await this.pool.query<{ max_version_number: number }>(
      'SELECT COALESCE(MAX(version_number), 0) AS max_version_number FROM versions WHERE project_id = $1',
      [input.projectId],
    );
    const versionNumber = Number(maxResult.rows[0].max_version_number) + 1;

    const inserted = await this.pool.query<{ version_id: number }>(
      `INSERT INTO versions (project_id, parent_version_id, version_number, scad_code, source, prompt)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING version_id`,
      [input.projectId, input.parentVersionId, versionNumber, input.scadCode, input.source, input.prompt],
    );
    const versionId = inserted.rows[0].version_id;

    for (const imageId of imageIds) {
      await this.pool.query(
        'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
        [versionId, imageId, 'geometry'],
      );
    }

    await this.pool.query(
      'UPDATE projects SET updated_at = now() WHERE project_id = $1',
      [input.projectId],
    );

    return this.getById(input.projectId, versionId);
  }

  private async assertImagesBelongToProject(projectId: number, imageIds: number[]): Promise<void> {
    if (imageIds.length === 0) {
      return;
    }
    const result = await this.pool.query<{ image_id: number }>(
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
}
