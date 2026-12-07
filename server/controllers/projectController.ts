import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../errors';
import { ProjectModel, type ProjectPatch } from '../models/projectModel';
import { containsLoneSurrogate } from '../models/textValidation';
import { parsePositiveIntId, requireSessionUserId } from './requestHelpers';

const MAX_VERSION_ID = 2147483647;
const MAX_STARTER_SCAD_BYTES = 102400;

function parseTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestError('Title must be a string');
  }
  return value.trim();
}

function parseStarterScadCode(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new BadRequestError('scadCode must be a string');
  }
  if (value.trim().length === 0) {
    throw new BadRequestError('scadCode must not be empty');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_STARTER_SCAD_BYTES) {
    throw new BadRequestError('scadCode must be at most 100 KB');
  }
  if (value.includes('\u0000')) {
    throw new BadRequestError('scadCode must not contain NUL characters');
  }
  if (containsLoneSurrogate(value)) {
    throw new BadRequestError('scadCode contains invalid characters');
  }
  return value;
}

function parsePatch(req: Request): ProjectPatch {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body) {
    throw new BadRequestError('Request body is required');
  }

  const patch: ProjectPatch = { title: null, description: null, visibility: null };
  let fieldCount = 0;

  if (body.title !== undefined) {
    patch.title = parseTitle(body.title);
    fieldCount += 1;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string') {
      throw new BadRequestError('Description must be a string');
    }
    patch.description = body.description.trim();
    fieldCount += 1;
  }
  if (body.visibility !== undefined) {
    if (body.visibility !== 'private' && body.visibility !== 'public') {
      throw new BadRequestError('Visibility must be private or public');
    }
    patch.visibility = body.visibility;
    fieldCount += 1;
  }
  if (fieldCount === 0) {
    throw new BadRequestError('No fields to update');
  }
  return patch;
}

function parseRemixVersionId(req: Request): number {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  const versionId = body.versionId;
  if (
    typeof versionId !== 'number' ||
    !Number.isInteger(versionId) ||
    versionId < 1 ||
    versionId > MAX_VERSION_ID
  ) {
    throw new BadRequestError('versionId must be a positive integer');
  }
  return versionId;
}

export class ProjectController {
  private projectModel: ProjectModel;

  constructor(projectModel: ProjectModel) {
    this.projectModel = projectModel;
  }

  list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projects = await this.projectModel.listOwned(userId);
      res.status(200).json({ projects });
    } catch (err) {
      next(err);
    }
  };

  create = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const body = req.body as Record<string, unknown> | undefined;
      if (!body) {
        throw new BadRequestError('Title is required');
      }
      const title = parseTitle(body.title);
      const starterScadCode = parseStarterScadCode(body.scadCode);
      const project = await this.projectModel.create(userId, title, starterScadCode);
      res.status(201).json({ project });
    } catch (err) {
      next(err);
    }
  };

  get = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const project = await this.projectModel.getViewable(projectId, req.session.userId);
      res.status(200).json({ project });
    } catch (err) {
      next(err);
    }
  };

  patch = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const patch = parsePatch(req);
      const project = await this.projectModel.update(projectId, userId, patch);
      res.status(200).json({ project });
    } catch (err) {
      next(err);
    }
  };

  destroy = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.delete(projectId, userId);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };

  remix = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const versionId = parseRemixVersionId(req);
      const project = await this.projectModel.remix(projectId, versionId, userId);
      res.status(201).json({ project });
    } catch (err) {
      next(err);
    }
  };
}
