import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, NotFoundError } from '../errors';
import { ProjectModel } from '../models/projectModel';
import { VersionModel } from '../models/versionModel';
import { inspectImageBuffer } from '../services/imageHeader';
import {
  parsePositiveIntId,
  requireSessionUserId,
  setBinaryAssetCacheHeaders,
} from './requestHelpers';

type NewVersionSource = 'manual' | 'lithophane' | 'image_edit' | 'cad_import';

const NEW_VERSION_SOURCES = ['manual', 'lithophane', 'image_edit', 'cad_import'];
const MAX_PROMPT_LENGTH = 4000;
const MAX_THUMBNAIL_DIMENSION = 2048;

interface VersionInput {
  scadCode: string;
  source: NewVersionSource;
  prompt: string | null;
}

function isNewVersionSource(value: string): value is NewVersionSource {
  for (const source of NEW_VERSION_SOURCES) {
    if (source === value) {
      return true;
    }
  }
  return false;
}

function parseVersionInput(req: Request): VersionInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body.scadCode !== 'string' || typeof body.source !== 'string') {
    throw new BadRequestError('scadCode and source are required');
  }
  if (!isNewVersionSource(body.source)) {
    throw new BadRequestError('source must be manual, lithophane, image_edit, or cad_import');
  }

  let prompt: string | null = null;
  if (body.prompt !== undefined && body.prompt !== null) {
    if (typeof body.prompt !== 'string') {
      throw new BadRequestError('prompt must be a string or null');
    }
    const trimmedPrompt = body.prompt.trim();
    if (trimmedPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestError(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
    }
    if (trimmedPrompt.length > 0) {
      prompt = trimmedPrompt;
    }
  }

  return { scadCode: body.scadCode, source: body.source, prompt };
}

export class VersionController {
  private projectModel: ProjectModel;
  private versionModel: VersionModel;

  constructor(projectModel: ProjectModel, versionModel: VersionModel) {
    this.projectModel = projectModel;
    this.versionModel = versionModel;
  }

  list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.getViewable(projectId, req.session.userId);
      const versions = await this.versionModel.listForProject(projectId);
      res.status(200).json({ versions });
    } catch (err) {
      next(err);
    }
  };

  get = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const versionId = parsePositiveIntId(req.params.versionId, 'Version');
      await this.projectModel.getViewable(projectId, req.session.userId);
      const version = await this.versionModel.getById(projectId, versionId);
      res.status(200).json({ version });
    } catch (err) {
      next(err);
    }
  };

  create = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      // Ownership check only; the parent version is resolved inside VersionModel
      // while the project row is locked, so concurrent saves stay consistent.
      await this.projectModel.getOwned(projectId, userId);
      const input = parseVersionInput(req);
      const version = await this.versionModel.create({
        projectId,
        parentVersionId: null,
        scadCode: input.scadCode,
        source: input.source,
        prompt: input.prompt,
      });
      res.status(201).json({ version });
    } catch (err) {
      next(err);
    }
  };

  restore = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const versionId = parsePositiveIntId(req.params.versionId, 'Version');
      await this.projectModel.getOwned(projectId, userId);
      const version = await this.versionModel.restore(projectId, versionId);
      res.status(201).json({ version });
    } catch (err) {
      next(err);
    }
  };

  // Runs before thumbnailUpload so invalid route IDs, non-owners, and missing
  // or cross-project versionIds get a uniform 404 without buffering the
  // multipart body in memory first.
  verifyThumbnailTarget = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const versionId = parsePositiveIntId(req.params.versionId, 'Version');
      await this.projectModel.getOwned(projectId, userId);
      await this.versionModel.existsInProject(projectId, versionId);
      next();
    } catch (err) {
      next(err);
    }
  };

  uploadThumbnail = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const versionId = parsePositiveIntId(req.params.versionId, 'Version');

      const file = req.file;
      if (file === undefined) {
        throw new BadRequestError('A thumbnail file field is required');
      }
      const header = inspectImageBuffer(file.buffer);
      if (header.mimeType !== 'image/png') {
        throw new BadRequestError('Thumbnail must be a PNG image');
      }
      if (header.width > MAX_THUMBNAIL_DIMENSION || header.height > MAX_THUMBNAIL_DIMENSION) {
        throw new BadRequestError(
          `Thumbnail dimensions must not exceed ${MAX_THUMBNAIL_DIMENSION} pixels`,
        );
      }

      await this.versionModel.setThumbnail(projectId, versionId, file.buffer);
      res.status(200).json({ ok: true, versionId, hasThumbnail: true });
    } catch (err) {
      next(err);
    }
  };

  getThumbnail = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const versionId = parsePositiveIntId(req.params.versionId, 'Version');
      const record = await this.versionModel.getThumbnailRecord(versionId);
      if (record === null) {
        throw new NotFoundError('Thumbnail not found');
      }
      let visibility: 'private' | 'public';
      try {
        const project = await this.projectModel.getViewable(record.projectId, req.session.userId);
        visibility = project.visibility;
      } catch (err) {
        // A private project must be indistinguishable from a missing one:
        // distinct 404 messages would act as a version existence oracle.
        if (err instanceof NotFoundError) {
          throw new NotFoundError('Thumbnail not found');
        }
        throw err;
      }
      if (record.thumbnailPng === null) {
        throw new NotFoundError('Thumbnail not found');
      }
      res.status(200);
      res.set('Content-Type', 'image/png');
      res.set('X-Content-Type-Options', 'nosniff');
      setBinaryAssetCacheHeaders(res, visibility, 60);
      res.send(record.thumbnailPng);
    } catch (err) {
      next(err);
    }
  };
}
