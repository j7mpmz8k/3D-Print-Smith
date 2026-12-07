import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError } from '../errors';

function isStateChangingMethod(method: string): boolean {
  switch (method.toUpperCase()) {
    case 'POST':
    case 'PUT':
    case 'PATCH':
    case 'DELETE':
      return true;
    default:
      return false;
  }
}

function parseOriginHeader(headerValue: string): string | null {
  const trimmed = headerValue.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveExpectedOrigin(req: Request): string | null {
  const configuredOrigin = process.env.APP_ORIGIN;
  if (configuredOrigin !== undefined && configuredOrigin.trim().length > 0) {
    return parseOriginHeader(configuredOrigin);
  }
  const host = req.get('host');
  if (host === undefined || host.trim().length === 0) {
    return null;
  }
  return `${req.protocol}://${host}`;
}

function isDisallowedFetchSite(secFetchSite: string | undefined): boolean {
  if (secFetchSite === undefined) {
    return false;
  }
  const normalized = secFetchSite.trim().toLowerCase();
  return normalized !== 'same-origin' && normalized !== 'none';
}

export function csrfGuard(req: Request, _res: Response, next: NextFunction): void {
  if (!isStateChangingMethod(req.method)) {
    next();
    return;
  }

  if (isDisallowedFetchSite(req.get('sec-fetch-site'))) {
    next(new ForbiddenError('Cross-origin request blocked'));
    return;
  }

  const originHeader = req.get('origin');
  const refererHeader = req.get('referer');
  const sourceHeader = originHeader !== undefined ? originHeader : refererHeader;
  if (sourceHeader !== undefined) {
    const requestOrigin = parseOriginHeader(sourceHeader);
    const expectedOrigin = resolveExpectedOrigin(req);
    if (requestOrigin === null || expectedOrigin === null || requestOrigin !== expectedOrigin) {
      next(new ForbiddenError('Cross-origin request blocked'));
      return;
    }
  }

  const contentType = req.get('content-type');
  if (contentType !== undefined) {
    const lowerType = contentType.trim().toLowerCase();
    const isSimpleFormType =
      lowerType.startsWith('text/plain') ||
      lowerType.startsWith('application/x-www-form-urlencoded');
    if (isSimpleFormType) {
      const requestedWith = req.get('x-requested-with');
      if (requestedWith === undefined || requestedWith.trim().length === 0) {
        next(new ForbiddenError('Cross-origin form request blocked'));
        return;
      }
    }
  }

  next();
}

export function aiModelsCsrfGuard(req: Request, _res: Response, next: NextFunction): void {
  const secFetchMode = req.get('sec-fetch-mode');
  if (secFetchMode !== undefined && secFetchMode.trim().toLowerCase() === 'navigate') {
    next(new ForbiddenError('Cross-origin navigation request blocked'));
    return;
  }
  const secFetchDest = req.get('sec-fetch-dest');
  if (secFetchDest !== undefined && secFetchDest.trim().toLowerCase() === 'document') {
    next(new ForbiddenError('Cross-origin document request blocked'));
    return;
  }
  if (isDisallowedFetchSite(req.get('sec-fetch-site'))) {
    next(new ForbiddenError('Cross-origin request blocked'));
    return;
  }
  next();
}
