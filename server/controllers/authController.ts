import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../errors';
import { UserModel } from '../models/userModel';

interface CredentialsInput {
  username: string;
  password: string;
}

function parseCredentials(req: Request): CredentialsInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body.username !== 'string' || typeof body.password !== 'string') {
    throw new BadRequestError('Username and password are required');
  }
  return {
    username: body.username,
    password: body.password,
  };
}

function regenerateSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function destroySession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.destroy((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export class AuthController {
  private userModel: UserModel;

  constructor(userModel: UserModel) {
    this.userModel = userModel;
  }

  signup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { username, password } = parseCredentials(req);
      const user = await this.userModel.createUser(username, password);
      await regenerateSession(req);
      req.session.userId = user.userId;
      await saveSession(req);
      res.status(201).json({ user });
    } catch (err) {
      next(err);
    }
  };

  login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { username, password } = parseCredentials(req);
      const user = await this.userModel.authenticate(username, password);
      await regenerateSession(req);
      req.session.userId = user.userId;
      await saveSession(req);
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  };

  logout = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await destroySession(req);
      res.clearCookie('connect.sid', { httpOnly: true, sameSite: 'lax' });
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };

  me = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (req.session.userId === undefined) {
        res.status(200).json({ user: null });
        return;
      }
      const user = await this.userModel.findById(req.session.userId);
      if (user === null) {
        await destroySession(req);
        res.clearCookie('connect.sid', { httpOnly: true, sameSite: 'lax' });
        res.status(200).json({ user: null });
        return;
      }
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  };
}
