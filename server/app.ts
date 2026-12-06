import connectPgSimple from 'connect-pg-simple';
import express, { type Express } from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import { AuthController } from './controllers/authController';
import { ImageController } from './controllers/imageController';
import { ProjectController } from './controllers/projectController';
import { VersionController } from './controllers/versionController';
import { errorHandler } from './middleware/errorHandler';
import { createRequireAuth } from './middleware/requireAuth';
import { ImageModel } from './models/imageModel';
import { ProjectModel } from './models/projectModel';
import { VersionModel } from './models/versionModel';
import { UserModel } from './models/userModel';
import { createAuthRouter } from './routes/authRoutes';
import { createImageAssetRouter, createProjectImageRouter } from './routes/imageRoutes';
import { createProjectRouter } from './routes/projectRoutes';
import { ScadParser } from './services/scadParser';

interface AppOptions {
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
  const requireAuth = createRequireAuth(userModel);
  const authController = new AuthController(userModel);
  app.use('/api/auth', createAuthRouter(authController, requireAuth));

  const scadParser = new ScadParser();
  const versionModel = new VersionModel(options.pool, scadParser);
  const projectModel = new ProjectModel(options.pool, versionModel);
  const projectController = new ProjectController(projectModel);
  const versionController = new VersionController(projectModel, versionModel);
  app.use('/api/projects', createProjectRouter(projectController, versionController, requireAuth));

  const imageModel = new ImageModel(options.pool);
  const imageController = new ImageController(imageModel, projectModel);
  app.use('/api/projects', createProjectImageRouter(imageController, requireAuth));
  app.use('/api/images', createImageAssetRouter(imageController));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(errorHandler);

  return app;
}
