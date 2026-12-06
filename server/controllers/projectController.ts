import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../errors';
import { ProjectModel, type ProjectPatch, type Visibility } from '../models/projectModel';

function requireSessionUserId(req: Request): number {
  const userId = req.session.userId;
  if (userId === undefined) {
    throw new UnauthorizedError('Authentication required');
  }
  return userId;
}

function parseProjectId(req: Request): number {
  const projectId = Number(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) {
    throw new NotFoundError('Project not found');
  }
  return projectId;
}

function parseTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestError('Title must be a string');
  }
  return value.trim();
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
    patch.visibility = body.visibility as Visibility;
    fieldCount += 1;
  }
  if (fieldCount === 0) {
    throw new BadRequestError('No fields to update');
  }
  return patch;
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
      const project = await this.projectModel.create(userId, title);
      res.status(201).json({ project });
    } catch (err) {
      next(err);
    }
  };

  get = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parseProjectId(req);
      const project = await this.projectModel.getViewable(projectId, req.session.userId);
      res.status(200).json({ project });
    } catch (err) {
      next(err);
    }
  };

  patch = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parseProjectId(req);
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
      const projectId = parseProjectId(req);
      await this.projectModel.delete(projectId, userId);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };
}
