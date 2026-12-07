import type { Request, Response } from 'express';
import { NotFoundError, UnauthorizedError } from '../errors';

// Route IDs are Postgres `integer` primary keys, so anything outside the
// positive signed 32-bit range can never resolve and must 404 before a query.
const MAX_ROUTE_ID = 2147483647;
const ROUTE_ID_PATTERN = /^[1-9]\d*$/;

export function requireSessionUserId(req: Request): number {
  const userId = req.session.userId;
  if (userId === undefined) {
    throw new UnauthorizedError('Authentication required');
  }
  return userId;
}

export function parsePositiveIntId(raw: string, label: string): number {
  const parsed = Number(raw);
  if (!ROUTE_ID_PATTERN.test(raw) || parsed > MAX_ROUTE_ID) {
    throw new NotFoundError(`${label} not found`);
  }
  return parsed;
}

// busboy decodes multipart filenames as latin1 by default, which mangles
// UTF-8 names into Mojibake; re-decode Latin-1 bytes as strict UTF-8 and fall
// back to the original string if the bytes are genuine Latin-1 rather than UTF-8.
export function decodeMultipartFilename(rawFilename: string): string {
  for (const [index] of Array.from({ length: rawFilename.length }).entries()) {
    if (rawFilename.charCodeAt(index) > 0xff) {
      return rawFilename;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(rawFilename, 'latin1'));
  } catch {
    return rawFilename;
  }
}

export function setBinaryAssetCacheHeaders(
  res: Response,
  visibility: 'private' | 'public',
  devMaxAgeSeconds: number,
): void {
  if (process.env.NODE_ENV === 'production') {
    if (visibility === 'private') {
      res.set('Cache-Control', 'private, no-store');
    } else {
      res.set('Cache-Control', 'private, max-age=300');
      res.set('Vary', 'Cookie');
    }
    return;
  }
  res.set('Cache-Control', `private, max-age=${devMaxAgeSeconds}`);
}
