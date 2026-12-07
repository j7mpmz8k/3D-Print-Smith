import type { Pool, PoolClient } from 'pg';
import { BadRequestError, NotFoundError } from '../errors';
import type { CadStoredFormat } from '../services/cadValidation';
import { ScadParser } from '../services/scadParser';
import { VersionModel, type VersionDetail } from './versionModel';

type Visibility = 'private' | 'public';

const EXPLORE_PAGE_SIZE = 20;
const MAX_TITLE_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_STARTER_SCAD_BYTES = 102400;
const REMIX_SUFFIX = ' (Remix)';

interface ProjectSummary {
  projectId: number;
  title: string;
  visibility: Visibility;
  latestVersionNumber: number;
  latestVersionId: number;
  hasThumbnail: boolean;
  updatedAt: string;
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

interface ExploreProjectRow {
  project_id: number;
  title: string;
  description: string;
  owner_username: string;
  latest_version_id: number;
  latest_version_number: number;
  has_thumbnail: boolean;
  remix_count: string;
  published_at: Date | null;
  updated_at: Date;
}

interface RemixOriginRow {
  project_id: number;
  title: string;
  visibility: Visibility;
  owner_user_id: number;
  owner_username: string;
  version_id: number;
  version_number: number;
}

interface SourceProjectRow {
  project_id: number;
  title: string;
  description: string;
}

interface SourceVersionRow {
  version_id: number;
  scad_code: string;
  thumbnail_png: Buffer | null;
}

interface SourceImageRow {
  image_id: number;
  original_filename: string;
  mime_type: string;
  width: number;
  height: number;
  data: Buffer;
}

interface SourceVersionImageRow {
  image_id: number;
  role: 'geometry' | 'reference';
}

interface SourceCadAssetRow {
  cad_asset_id: number;
  original_filename: string;
  source_format: string;
  stored_format: CadStoredFormat;
  mime_type: string;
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
  data: Buffer;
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

function toExploreProjectSummary(row: ExploreProjectRow): ExploreProjectSummary {
  return {
    projectId: Number(row.project_id),
    title: row.title,
    description: row.description,
    ownerUsername: row.owner_username,
    latestVersionId: Number(row.latest_version_id),
    latestVersionNumber: Number(row.latest_version_number),
    hasThumbnail: row.has_thumbnail,
    remixCount: Number(row.remix_count),
    publishedAt: row.published_at === null ? null : row.published_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function containsForbiddenCharacter(value: string): boolean {
  for (const [index] of Array.from({ length: value.length }).entries()) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
    if (isLoneSurrogateAt(value, index)) {
      return true;
    }
  }
  return false;
}

// UTF-16 surrogate halves never appear alone in valid text: a high surrogate
// must be followed by a low surrogate, and a low surrogate must follow one.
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

// Multi-line descriptions may contain standard newlines and tabs, while NUL,
// other C0 controls, DEL, C1 controls, and lone UTF-16 surrogates are blocked.
function containsForbiddenDescriptionCharacter(value: string): boolean {
  for (const [index] of Array.from({ length: value.length }).entries()) {
    const code = value.charCodeAt(index);
    const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
    const isControl =
      (code <= 0x1f && !isAllowedWhitespace) || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (isControl || isLoneSurrogateAt(value, index)) {
      return true;
    }
  }
  return false;
}

// Titles are trimmed and must land between 1 and 100 visible characters with
// no NUL or other control bytes, or Postgres would reject the row with a 500.
function validateTitle(rawTitle: string): string {
  const trimmedTitle = rawTitle.trim();
  if (trimmedTitle.length < 1 || trimmedTitle.length > MAX_TITLE_LENGTH) {
    throw new BadRequestError('Title must be between 1 and 100 characters');
  }
  if (containsForbiddenCharacter(trimmedTitle)) {
    throw new BadRequestError('Title contains invalid characters');
  }
  return trimmedTitle;
}

function validateDescription(rawDescription: string): string {
  const trimmedDescription = rawDescription.trim();
  if (trimmedDescription.length > MAX_DESCRIPTION_LENGTH) {
    throw new BadRequestError(`Description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  if (containsForbiddenDescriptionCharacter(trimmedDescription)) {
    throw new BadRequestError('Description contains invalid characters');
  }
  return trimmedDescription;
}

function validateStarterScadCode(scadCode: string): string {
  if (scadCode.trim().length === 0) {
    throw new BadRequestError('scadCode must not be empty');
  }
  if (Buffer.byteLength(scadCode, 'utf8') > MAX_STARTER_SCAD_BYTES) {
    throw new BadRequestError('scadCode must be at most 100 KB');
  }
  if (scadCode.includes('\u0000')) {
    throw new BadRequestError('scadCode must not contain NUL characters');
  }
  if (containsLoneSurrogate(scadCode)) {
    throw new BadRequestError('scadCode contains invalid characters');
  }
  return scadCode;
}

// Slicing UTF-16 code units can cut an astral character (emoji, etc.) in half,
// leaving a lone high surrogate that Postgres serializes as U+FFFD mojibake.
function dropTrailingHighSurrogate(sliced: string): string {
  const lastCode = sliced.length > 0 ? sliced.charCodeAt(sliced.length - 1) : 0;
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

function deriveRemixTitle(sourceTitle: string): string {
  const trimmed = sourceTitle.trim();
  if (trimmed.endsWith(REMIX_SUFFIX)) {
    return dropTrailingHighSurrogate(trimmed.slice(0, MAX_TITLE_LENGTH)).trim();
  }
  const maxBaseLength = MAX_TITLE_LENGTH - REMIX_SUFFIX.length;
  const base = dropTrailingHighSurrogate(trimmed.slice(0, maxBaseLength)).trimEnd();
  if (base.length === 0) {
    return 'Remix';
  }
  return `${base}${REMIX_SUFFIX}`;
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

export interface ProjectPatch {
  title: string | null;
  description: string | null;
  visibility: Visibility | null;
}

export function containsLoneSurrogate(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    if (isLoneSurrogateAt(value, index)) {
      return true;
    }
    index += 1;
  }
  return false;
}

export class ProjectModel {
  private pool: Pool;
  private versionModel: VersionModel;
  private scadParser: ScadParser;

  constructor(pool: Pool, versionModel: VersionModel, scadParser: ScadParser) {
    this.pool = pool;
    this.versionModel = versionModel;
    this.scadParser = scadParser;
  }

  async listOwned(userId: number): Promise<ProjectSummary[]> {
    const result = await this.pool.query<ProjectSummaryRow>(
      `SELECT p.project_id, p.title, p.visibility, p.updated_at,
              latest.version_id AS latest_version_id,
              latest.version_number AS latest_version_number,
              latest.has_thumbnail
       FROM projects p
       JOIN (
         SELECT DISTINCT ON (project_id) project_id, version_id, version_number,
                (thumbnail_png IS NOT NULL) AS has_thumbnail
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

  async listPublicExplore(search: string, page: number): Promise<ExploreResponse> {
    const params: unknown[] = [];
    let whereClause = "WHERE p.visibility = 'public'";
    if (search.length > 0) {
      params.push(`%${escapeLikePattern(search)}%`);
      whereClause += ` AND p.title ILIKE $${params.length} ESCAPE '\\'`;
    }

    const countResult = await this.pool.query<{ total_count: string }>(
      `SELECT COUNT(*) AS total_count
       FROM projects p
       ${whereClause}`,
      params,
    );
    const totalCount = Number(countResult.rows[0].total_count);
    const totalPages = Math.ceil(totalCount / EXPLORE_PAGE_SIZE);

    const offset = (page - 1) * EXPLORE_PAGE_SIZE;
    const listParams: unknown[] = [...params, EXPLORE_PAGE_SIZE, offset];
    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    const result = await this.pool.query<ExploreProjectRow>(
      `SELECT p.project_id, p.title, p.description, u.username AS owner_username,
              p.published_at, p.updated_at,
              latest.version_id AS latest_version_id,
              latest.version_number AS latest_version_number,
              latest.has_thumbnail,
              COALESCE(remixes.remix_count, 0) AS remix_count
       FROM projects p
       JOIN users u ON u.user_id = p.owner_user_id
       JOIN (
         SELECT DISTINCT ON (project_id) project_id, version_id, version_number,
                (thumbnail_png IS NOT NULL) AS has_thumbnail
         FROM versions
         ORDER BY project_id, version_number DESC
       ) latest ON latest.project_id = p.project_id
       LEFT JOIN (
         SELECT pv.project_id, COUNT(DISTINCT r.project_id) AS remix_count
         FROM versions pv
         JOIN projects r ON r.remixed_from_version_id = pv.version_id
         GROUP BY pv.project_id
       ) remixes ON remixes.project_id = p.project_id
       ${whereClause}
       ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.project_id DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      listParams,
    );

    const projects: ExploreProjectSummary[] = [];
    for (const row of result.rows) {
      projects.push(toExploreProjectSummary(row));
    }

    return {
      projects,
      page,
      pageSize: EXPLORE_PAGE_SIZE,
      totalCount,
      totalPages,
    };
  }

  async create(
    userId: number,
    title: string,
    starterScadCode: string | null = null,
  ): Promise<ProjectDetail> {
    const trimmedTitle = validateTitle(title);
    const effectiveScadCode =
      starterScadCode === null ? STARTER_SCAD_CODE : validateStarterScadCode(starterScadCode);
    const projectId = await this.withTransaction(async (client) => {
      const inserted = await client.query<{ project_id: number }>(
        'INSERT INTO projects (owner_user_id, title) VALUES ($1, $2) RETURNING project_id',
        [userId, trimmedTitle],
      );
      const createdId = Number(inserted.rows[0].project_id);
      await this.versionModel.createStarterVersion(client, createdId, effectiveScadCode);
      return createdId;
    });
    return this.getOwned(projectId, userId);
  }

  async remix(sourceProjectId: number, versionId: number, userId: number): Promise<ProjectDetail> {
    const newProjectId = await this.withTransaction(async (client) => {
      const projectResult = await client.query<SourceProjectRow>(
        `SELECT project_id, title, description
         FROM projects
         WHERE project_id = $1 AND visibility = 'public'
         FOR SHARE`,
        [sourceProjectId],
      );
      if (projectResult.rows.length === 0) {
        throw new NotFoundError('Project not found');
      }
      const sourceProject = projectResult.rows[0];

      const versionResult = await client.query<SourceVersionRow>(
        `SELECT version_id, scad_code, thumbnail_png
         FROM versions
         WHERE version_id = $1 AND project_id = $2`,
        [versionId, sourceProjectId],
      );
      if (versionResult.rows.length === 0) {
        throw new NotFoundError('Version not found');
      }
      const sourceVersion = versionResult.rows[0];

      const imageResult = await client.query<SourceImageRow>(
        `SELECT DISTINCT i.image_id, i.original_filename, i.mime_type, i.width, i.height, i.data
         FROM version_images vi
         JOIN images i ON i.image_id = vi.image_id
         WHERE vi.version_id = $1
         ORDER BY i.image_id ASC`,
        [versionId],
      );
      const linkResult = await client.query<SourceVersionImageRow>(
        `SELECT image_id, role
         FROM version_images
         WHERE version_id = $1
         ORDER BY role ASC, image_id ASC`,
        [versionId],
      );
      const cadAssetResult = await client.query<SourceCadAssetRow>(
        `SELECT ca.cad_asset_id, ca.original_filename, ca.source_format, ca.stored_format,
                ca.mime_type, ca.triangle_count,
                ca.bbox_min_x, ca.bbox_min_y, ca.bbox_min_z,
                ca.bbox_max_x, ca.bbox_max_y, ca.bbox_max_z,
                ca.size_x, ca.size_y, ca.size_z, ca.data
         FROM version_cad_assets vca
         JOIN cad_assets ca ON ca.cad_asset_id = vca.cad_asset_id
         WHERE vca.version_id = $1
         ORDER BY ca.cad_asset_id ASC`,
        [versionId],
      );

      const newTitle = validateTitle(deriveRemixTitle(sourceProject.title));
      const insertedProject = await client.query<{ project_id: number }>(
        `INSERT INTO projects
           (owner_user_id, title, description, visibility, remixed_from_version_id)
         VALUES ($1, $2, $3, 'private', $4)
         RETURNING project_id`,
        [userId, newTitle, sourceProject.description, versionId],
      );
      const createdProjectId = Number(insertedProject.rows[0].project_id);

      const idMap = new Map<number, number>();
      const copiedNewImageIds = new Set<number>();
      for (const imageRow of imageResult.rows) {
        const insertedImage = await client.query<{ image_id: number }>(
          `INSERT INTO images
             (project_id, derived_from_image_id, original_filename, mime_type, width, height, data)
           VALUES ($1, NULL, $2, $3, $4, $5, $6)
           RETURNING image_id`,
          [
            createdProjectId,
            imageRow.original_filename,
            imageRow.mime_type,
            imageRow.width,
            imageRow.height,
            imageRow.data,
          ],
        );
        const newImageId = Number(insertedImage.rows[0].image_id);
        idMap.set(Number(imageRow.image_id), newImageId);
        copiedNewImageIds.add(newImageId);
      }

      const cadIdMap = new Map<number, number>();
      const copiedNewCadAssets = new Map<number, CadStoredFormat>();
      for (const cadRow of cadAssetResult.rows) {
        const insertedCad = await client.query<{ cad_asset_id: number }>(
          `INSERT INTO cad_assets (
             project_id, original_filename, source_format, stored_format, mime_type,
             triangle_count, bbox_min_x, bbox_min_y, bbox_min_z,
             bbox_max_x, bbox_max_y, bbox_max_z, size_x, size_y, size_z, data
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           RETURNING cad_asset_id`,
          [
            createdProjectId,
            cadRow.original_filename,
            cadRow.source_format,
            cadRow.stored_format,
            cadRow.mime_type,
            cadRow.triangle_count,
            cadRow.bbox_min_x,
            cadRow.bbox_min_y,
            cadRow.bbox_min_z,
            cadRow.bbox_max_x,
            cadRow.bbox_max_y,
            cadRow.bbox_max_z,
            cadRow.size_x,
            cadRow.size_y,
            cadRow.size_z,
            cadRow.data,
          ],
        );
        const newCadAssetId = Number(insertedCad.rows[0].cad_asset_id);
        cadIdMap.set(Number(cadRow.cad_asset_id), newCadAssetId);
        copiedNewCadAssets.set(newCadAssetId, cadRow.stored_format);
      }

      const imageRewrittenScadCode = this.scadParser.rewriteImageIds(
        sourceVersion.scad_code,
        idMap,
      );
      const rewrittenScadCode = this.scadParser.rewriteCadAssetIds(
        imageRewrittenScadCode,
        cadIdMap,
      );
      const insertedVersion = await client.query<{ version_id: number }>(
        `INSERT INTO versions
           (project_id, parent_version_id, version_number, scad_code, source, prompt, thumbnail_png)
         VALUES ($1, NULL, 1, $2, 'remix', NULL, $3)
         RETURNING version_id`,
        [createdProjectId, rewrittenScadCode, sourceVersion.thumbnail_png],
      );
      const newVersionId = Number(insertedVersion.rows[0].version_id);

      for (const linkRow of linkResult.rows) {
        if (linkRow.role === 'reference') {
          const mappedImageId = idMap.get(Number(linkRow.image_id));
          if (mappedImageId !== undefined) {
            await client.query(
              'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
              [newVersionId, mappedImageId, 'reference'],
            );
          }
        }
      }

      const geometryImageIds = this.scadParser.extractGeometryImageIds(rewrittenScadCode);
      for (const geometryImageId of geometryImageIds) {
        if (copiedNewImageIds.has(geometryImageId)) {
          await client.query(
            'INSERT INTO version_images (version_id, image_id, role) VALUES ($1, $2, $3)',
            [newVersionId, geometryImageId, 'geometry'],
          );
        }
      }

      const geometryCadAssets = this.scadParser.extractGeometryCadAssets(rewrittenScadCode);
      const linkedCadAssetIds = new Set<number>();
      for (const ref of geometryCadAssets) {
        const copiedFormat = copiedNewCadAssets.get(ref.cadAssetId);
        if (copiedFormat === ref.extension && !linkedCadAssetIds.has(ref.cadAssetId)) {
          linkedCadAssetIds.add(ref.cadAssetId);
          await client.query(
            'INSERT INTO version_cad_assets (version_id, cad_asset_id) VALUES ($1, $2)',
            [newVersionId, ref.cadAssetId],
          );
        }
      }

      return createdProjectId;
    });

    return this.getOwned(newProjectId, userId);
  }

  // Runs multi-step project mutations atomically so partial inserts never persist.
  private async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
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
    return this.toDetail(result.rows[0], true, userId);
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
    return this.toDetail(row, isOwner, viewerUserId);
  }

  async update(projectId: number, userId: number, patch: ProjectPatch): Promise<ProjectDetail> {
    const updates: string[] = [];
    const values: unknown[] = [];
    if (patch.title !== null) {
      values.push(validateTitle(patch.title));
      updates.push(`title = $${values.length}`);
    }
    if (patch.description !== null) {
      values.push(validateDescription(patch.description));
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

  private async toDetail(
    row: ProjectDetailRow,
    isOwner: boolean,
    viewerUserId: number | undefined,
  ): Promise<ProjectDetail> {
    const latestVersion = await this.versionModel.getLatest(row.project_id);
    const remixedFrom = await this.resolveRemixOrigin(row, viewerUserId);
    return {
      projectId: Number(row.project_id),
      title: row.title,
      description: row.description,
      visibility: row.visibility,
      ownerUserId: Number(row.owner_user_id),
      ownerUsername: row.owner_username,
      isOwner,
      // The origin id is only exposed when its origin is viewable: an
      // unpublished or deleted original is masked as 'deleted', so leaking its
      // version_id would prove the private project still exists.
      remixedFromVersionId:
        remixedFrom !== null && remixedFrom.status === 'available' ? remixedFrom.versionId : null,
      remixedFrom,
      publishedAt: row.published_at === null ? null : row.published_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      latestVersion,
    };
  }

  private async resolveRemixOrigin(
    row: ProjectDetailRow,
    viewerUserId: number | undefined,
  ): Promise<RemixOrigin | null> {
    if (row.remixed_from_version_id !== null) {
      const originResult = await this.pool.query<RemixOriginRow>(
        `SELECT p.project_id, p.title, p.visibility, p.owner_user_id,
                u.username AS owner_username, v.version_id, v.version_number
         FROM versions v
         JOIN projects p ON p.project_id = v.project_id
         JOIN users u ON u.user_id = p.owner_user_id
         WHERE v.version_id = $1`,
        [row.remixed_from_version_id],
      );
      if (originResult.rows.length === 0) {
        return { status: 'deleted' };
      }
      const origin = originResult.rows[0];
      const originOwnerId = Number(origin.owner_user_id);
      const isOriginOwner = viewerUserId !== undefined && viewerUserId === originOwnerId;
      if (origin.visibility === 'public' || isOriginOwner) {
        return {
          status: 'available',
          projectId: Number(origin.project_id),
          projectTitle: origin.title,
          ownerUsername: origin.owner_username,
          versionId: Number(origin.version_id),
          versionNumber: Number(origin.version_number),
        };
      }
      return { status: 'deleted' };
    }

    const v1Result = await this.pool.query<{ source: string }>(
      `SELECT source
       FROM versions
       WHERE project_id = $1 AND version_number = 1
       LIMIT 1`,
      [row.project_id],
    );
    if (v1Result.rows.length > 0 && v1Result.rows[0].source === 'remix') {
      return { status: 'deleted' };
    }
    return null;
  }
}
