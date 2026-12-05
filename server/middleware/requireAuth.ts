import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../errors';

declare module 'express-session' {
  interface SessionData {
    userId?: number;
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (req.session.userId === undefined) {
    next(new UnauthorizedError('Authentication required'));
    return;
  }
  next();
}
