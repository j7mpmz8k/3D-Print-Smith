import connectPgSimple from 'connect-pg-simple';
import express, { type Express } from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import { AuthController } from './controllers/authController';
import { errorHandler } from './middleware/errorHandler';
import { UserModel } from './models/userModel';
import { createAuthRouter } from './routes/authRoutes';

export interface AppOptions {
  pool: Pool;
  sessionSecret: string;
}

export function createApp(options: AppOptions): Express {
  const app = express();

  app.use(express.json({ limit: '1mb' }));

  const PgSessionStore = connectPgSimple(session);
  app.use(
    session({
      store: new PgSessionStore({
        pool: options.pool,
        tableName: 'session',
        createTableIfMissing: false,
      }),
      secret: options.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
      },
    }),
  );

  const userModel = new UserModel(options.pool);
  const authController = new AuthController(userModel);
  app.use('/api/auth', createAuthRouter(authController));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(errorHandler);

  return app;
}
