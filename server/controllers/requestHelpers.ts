import type { Request } from 'express';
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
