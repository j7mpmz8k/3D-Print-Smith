import type { Pool } from 'pg';
import { BadRequestError, NotFoundError } from '../errors';
import { VersionModel, type VersionDetail } from './versionModel';

type Visibility = 'private' | 'public';

interface ProjectSummary {
  projectId: number;
  title: string;
  visibility: Visibility;
  latestVersionNumber: number;
  latestVersionId: number;
  hasThumbnail: boolean;
  updatedAt: string;
}

export interface ProjectPatch {
  title: string | null;
  description: string | null;
  visibility: Visibility | null;
}

interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  visibility: Visibility;
  ownerUserId: number;
  ownerUsername: string;
  isOwner: boolean;
  remixedFromVersionId: number | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersion: VersionDetail;
}

const STARTER_SCAD_CODE = `// Describe your part in the prompt box, or upload a photo to make a lithophane.
cube(10);`;

interface ProjectSummaryRow {
  project_id: number;
  title: string;
  visibility: Visibility;
  latest_version_id: number;
  latest_version_number: number;
  has_thumbnail: boolean;
  updated_at: Date;
}

interface ProjectDetailRow {
  project_id: number;
  title: string;
  description: string;
  visibility: Visibility;
  owner_user_id: number;
  owner_username: string;
  remixed_from_version_id: number | null;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const PROJECT_DETAIL_COLUMNS = `
  p.project_id, p.title, p.description, p.visibility, p.owner_user_id,
  u.username AS owner_username, p.remixed_from_version_id, p.published_at,
  p.created_at, p.updated_at`;

function toProjectSummary(row: ProjectSummaryRow): ProjectSummary {
  return {
    projectId: Number(row.project_id),
    title: row.title,
    visibility: row.visibility,
    latestVersionNumber: Number(row.latest_version_number),
    latestVersionId: Number(row.latest_version_id),
    hasThumbnail: row.has_thumbnail,
    updatedAt: row.updated_at.toISOString(),
  };
}

function containsForbiddenCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

// Titles are trimmed and must land between 1 and 100 visible characters with
// no NUL or other control bytes, or Postgres would reject the row with a 500.
function validateTitle(rawTitle: string): string {
  const trimmedTitle = rawTitle.trim();
  if (trimmedTitle.length < 1 || trimmedTitle.length > 100) {
    throw new BadRequestError('Title must be between 1 and 100 characters');
  }
  if (containsForbiddenCharacter(trimmedTitle)) {
    throw new BadRequestError('Title contains invalid characters');
  }
  return trimmedTitle;
}

export class ProjectModel {
  private pool: Pool;
  private versionModel: VersionModel;

  constructor(pool: Pool, versionModel: VersionModel) {
    this.pool = pool;
    this.versionModel = versionModel;
  }

  async listOwned(userId: number): Promise<ProjectSummary[]> {
    const result = await this.pool.query<ProjectSummaryRow>(
      `SELECT p.project_id, p.title, p.visibility, p.updated_at,
              latest.version_id AS latest_version_id,
              latest.version_number AS latest_version_number,
              (latest.thumbnail_png IS NOT NULL) AS has_thumbnail
       FROM projects p
       JOIN (
         SELECT DISTINCT ON (project_id) project_id, version_id, version_number, thumbnail_png
         FROM versions
         ORDER BY project_id, version_number DESC
       ) latest ON latest.project_id = p.project_id
       WHERE p.owner_user_id = $1
       ORDER BY p.updated_at DESC`,
      [userId],
    );
    const projects: ProjectSummary[] = [];
    for (const row of result.rows) {
      projects.push(toProjectSummary(row));
    }
    return projects;
  }

  async create(userId: number, title: string): Promise<ProjectDetail> {
    const trimmedTitle = validateTitle(title);
    const projectId = await this.insertProjectWithStarterVersion(userId, trimmedTitle);
    return this.getOwned(projectId, userId);
  }

  // The projects row and its starter version 1 must commit together: separate
  // auto-committed inserts would leave a permanent orphan versionless project
  // (invisible in listOwned, and toDetail would throw Version not found)
  // whenever the second insert failed or a concurrent read ran in between.
  private async insertProjectWithStarterVersion(userId: number, trimmedTitle: string): Promise<number> {
    const client = await this.pool.connect();
    let projectId: number;
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const inserted = await client.query<{ project_id: number }>(
        'INSERT INTO projects (owner_user_id, title) VALUES ($1, $2) RETURNING project_id',
        [userId, trimmedTitle],
      );
      projectId = inserted.rows[0].project_id;
      await this.versionModel.createStarterVersion(client, projectId, STARTER_SCAD_CODE);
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
    return projectId;
  }

  async getOwned(projectId: number, userId: number): Promise<ProjectDetail> {
    const result = await this.pool.query<ProjectDetailRow>(
      `SELECT ${PROJECT_DETAIL_COLUMNS}
       FROM projects p
       JOIN users u ON u.user_id = p.owner_user_id
       WHERE p.project_id = $1 AND p.owner_user_id = $2`,
      [projectId, userId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Project not found');
    }
    return this.toDetail(result.rows[0], true);
  }

  async getViewable(projectId: number, viewerUserId: number | undefined): Promise<ProjectDetail> {
    const result = await this.pool.query<ProjectDetailRow>(
      `SELECT ${PROJECT_DETAIL_COLUMNS}
       FROM projects p
       JOIN users u ON u.user_id = p.owner_user_id
       WHERE p.project_id = $1`,
      [projectId],
    );
    if (result.rows.length === 0) {
      throw new NotFoundError('Project not found');
    }
    const row = result.rows[0];
    const isOwner = viewerUserId !== undefined && viewerUserId === row.owner_user_id;
    if (row.visibility === 'private' && !isOwner) {
      throw new NotFoundError('Project not found');
    }
    return this.toDetail(row, isOwner);
  }

  async update(projectId: number, userId: number, patch: ProjectPatch): Promise<ProjectDetail> {
    const updates: string[] = [];
    const values: unknown[] = [];
    if (patch.title !== null) {
      values.push(validateTitle(patch.title));
      updates.push(`title = $${values.length}`);
    }
    if (patch.description !== null) {
      if (patch.description.includes('\u0000')) {
        throw new BadRequestError('Description must not contain NUL characters');
      }
      values.push(patch.description);
      updates.push(`description = $${values.length}`);
    }
    if (patch.visibility !== null) {
      values.push(patch.visibility);
      updates.push(`visibility = $${values.length}`);
      if (patch.visibility === 'public') {
        updates.push('published_at = COALESCE(published_at, now())');
      }
    }
    if (updates.length === 0) {
      throw new BadRequestError('No fields to update');
    }

    updates.push('updated_at = now()');
    values.push(projectId);
    values.push(userId);
    const result = await this.pool.query(
      `UPDATE projects SET ${updates.join(', ')}
       WHERE project_id = $${values.length - 1} AND owner_user_id = $${values.length}`,
      values,
    );
    if (result.rowCount === 0) {
      throw new NotFoundError('Project not found');
    }
    return this.getOwned(projectId, userId);
  }

  async delete(projectId: number, userId: number): Promise<void> {
    const result = await this.pool.query(
      'DELETE FROM projects WHERE project_id = $1 AND owner_user_id = $2',
      [projectId, userId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError('Project not found');
    }
  }

  private async toDetail(row: ProjectDetailRow, isOwner: boolean): Promise<ProjectDetail> {
    const latestVersion = await this.versionModel.getLatest(row.project_id);
    return {
      projectId: Number(row.project_id),
      title: row.title,
      description: row.description,
      visibility: row.visibility,
      ownerUserId: Number(row.owner_user_id),
      ownerUsername: row.owner_username,
      isOwner,
      remixedFromVersionId:
        row.remixed_from_version_id === null ? null : Number(row.remixed_from_version_id),
      publishedAt: row.published_at === null ? null : row.published_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      latestVersion,
    };
  }
}
