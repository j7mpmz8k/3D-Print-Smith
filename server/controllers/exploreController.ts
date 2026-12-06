import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../errors';
import { ProjectModel } from '../models/projectModel';

const MAX_SEARCH_LENGTH = 100;
const MAX_PAGE = 2147483647;
const PAGE_PATTERN = /^[1-9]\d*$/;

function containsForbiddenCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function parseSearchQuery(raw: unknown): string {
  if (raw === undefined) {
    return '';
  }
  if (typeof raw !== 'string') {
    throw new BadRequestError('search must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_SEARCH_LENGTH) {
    throw new BadRequestError(`search must be at most ${MAX_SEARCH_LENGTH} characters`);
  }
  if (containsForbiddenCharacter(trimmed)) {
    throw new BadRequestError('search contains invalid characters');
  }
  return trimmed;
}

function parsePageQuery(raw: unknown): number {
  if (raw === undefined || raw === '') {
    return 1;
  }
  if (typeof raw !== 'string' || !PAGE_PATTERN.test(raw)) {
    throw new BadRequestError('page must be a positive integer');
  }
  const parsed = Number(raw);
  if (parsed > MAX_PAGE) {
    throw new BadRequestError('page must be a positive integer');
  }
  return parsed;
}

export class ExploreController {
  private projectModel: ProjectModel;

  constructor(projectModel: ProjectModel) {
    this.projectModel = projectModel;
  }

  list = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const search = parseSearchQuery(req.query.search);
      const page = parsePageQuery(req.query.page);
      const result = await this.projectModel.listPublicExplore(search, page);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}
