import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../errors';
import { ProjectModel } from '../models/projectModel';
import { VersionModel } from '../models/versionModel';
import { parsePositiveIntId, requireSessionUserId } from './requestHelpers';

type NewVersionSource = 'manual' | 'lithophane' | 'image_edit';

const NEW_VERSION_SOURCES = ['manual', 'lithophane', 'image_edit'];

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
    throw new BadRequestError('source must be manual, lithophane, or image_edit');
  }

  let prompt: string | null = null;
  if (body.prompt !== undefined && body.prompt !== null) {
    if (typeof body.prompt !== 'string') {
      throw new BadRequestError('prompt must be a string or null');
    }
    const trimmedPrompt = body.prompt.trim();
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
}
