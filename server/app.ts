import connectPgSimple from 'connect-pg-simple';
import express, { type Express } from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import { AiController } from './controllers/aiController';
import { AuthController } from './controllers/authController';
import { CadAssetController } from './controllers/cadAssetController';
import { ExploreController } from './controllers/exploreController';
import { ImageController } from './controllers/imageController';
import { ProjectController } from './controllers/projectController';
import { SettingsController } from './controllers/settingsController';
import { VersionController } from './controllers/versionController';
import { errorHandler } from './middleware/errorHandler';
import { createRequireAuth } from './middleware/requireAuth';
import { AiRequestModel } from './models/aiRequestModel';
import { AiSettingsModel } from './models/aiSettingsModel';
import { CadAssetModel } from './models/cadAssetModel';
import { ImageModel } from './models/imageModel';
import { ProjectModel } from './models/projectModel';
import { VersionModel } from './models/versionModel';
import { UserModel } from './models/userModel';
import { createAiRouter } from './routes/aiRoutes';
import { createAuthRouter } from './routes/authRoutes';
import { createCadAssetRouter, createProjectCadAssetRouter } from './routes/cadAssetRoutes';
import { createExploreRouter } from './routes/exploreRoutes';
import { createImageAssetRouter, createProjectImageRouter } from './routes/imageRoutes';
import { createProjectRouter } from './routes/projectRoutes';
import { createSettingsRouter } from './routes/settingsRoutes';
import { createThumbnailRouter } from './routes/thumbnailRoutes';
import { AiService } from './services/aiService';
import { CryptoService } from './services/cryptoService';
import { ScadParser } from './services/scadParser';

const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface AppOptions {
  pool: Pool;
  sessionSecret: string;
  encryptionKey: string;
  aiTimeoutMs: number;
  aiFetch: typeof fetch;
}

export function createApp(options: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    res.set('Content-Security-Policy', "frame-ancestors 'none'");
    next();
  });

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
        maxAge: SESSION_MAX_AGE_MS,
        secure: process.env.NODE_ENV === 'production',
      },
    }),
  );

  const userModel = new UserModel(options.pool);
  const requireAuth = createRequireAuth(userModel);
  const authController = new AuthController(userModel);
  app.use('/api/auth', createAuthRouter(authController, requireAuth));

  const scadParser = new ScadParser();
  const versionModel = new VersionModel(options.pool, scadParser);
  const projectModel = new ProjectModel(options.pool, versionModel, scadParser);
  const projectController = new ProjectController(projectModel);
  const versionController = new VersionController(projectModel, versionModel);
  const exploreController = new ExploreController(projectModel);
  app.use('/api/projects', createProjectRouter(projectController, versionController, requireAuth));
  app.use('/api/explore', createExploreRouter(exploreController));
  app.use('/api/versions', createThumbnailRouter(versionController));

  const imageModel = new ImageModel(options.pool);
  const imageController = new ImageController(imageModel, projectModel);
  app.use('/api/projects', createProjectImageRouter(imageController, requireAuth));
  app.use('/api/images', createImageAssetRouter(imageController));

  const cadAssetModel = new CadAssetModel(options.pool);
  const cadAssetController = new CadAssetController(cadAssetModel, projectModel);
  app.use('/api/projects', createProjectCadAssetRouter(cadAssetController, requireAuth));
  app.use('/api/cad-assets', createCadAssetRouter(cadAssetController));

  const cryptoService = new CryptoService(options.encryptionKey);
  const aiSettingsModel = new AiSettingsModel(options.pool, cryptoService);
  const aiRequestModel = new AiRequestModel(options.pool);
  const aiService = new AiService(options.aiFetch, options.aiTimeoutMs);
  const settingsController = new SettingsController(aiSettingsModel, aiRequestModel, aiService);
  const aiController = new AiController(
    projectModel,
    versionModel,
    imageModel,
    cadAssetModel,
    aiSettingsModel,
    aiRequestModel,
    aiService,
  );
  app.use('/api/settings/ai', createSettingsRouter(settingsController, requireAuth));
  app.use('/api/projects', createAiRouter(aiController, requireAuth));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(errorHandler);

  return app;
}
