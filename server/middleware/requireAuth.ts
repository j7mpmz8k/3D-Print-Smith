import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { UnauthorizedError } from '../errors';
import type { UserModel } from '../models/userModel';
import {
  destroySession,
  getSessionCookieOptions,
  SESSION_COOKIE_NAME,
} from '../sessionHelpers';

declare module 'express-session' {
  interface SessionData {
    userId?: number;
  }
}

// Factory injection keeps this middleware SQL-free: the session's userId is
// verified against the users table through the injected UserModel, so a session
// row that outlives its deleted user is destroyed and rejected with 401 instead
// of leaking stale ownership into downstream queries (FK failures -> 500).
export function createRequireAuth(userModel: UserModel): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const userId = req.session.userId;
    if (userId === undefined) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }
    try {
      const user = await userModel.findById(userId);
      if (user === null) {
        await destroySession(req);
        res.clearCookie(SESSION_COOKIE_NAME, getSessionCookieOptions());
        next(new UnauthorizedError('Authentication required'));
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
