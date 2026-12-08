import { join } from 'node:path';
import connectPgSimple from 'connect-pg-simple';
import express, { type Express } from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import { AiController } from './controllers/aiController';
import { AuthController } from './controllers/authController';
import { CadAssetController } from './controllers/cadAssetController';
import { ExploreController } from './controllers/exploreController';
import { ImageController } from './controllers/imageController';
import { MeshAiController } from './controllers/meshAiController';
import { ProjectController } from './controllers/projectController';
import { SettingsController } from './controllers/settingsController';
import { VersionController } from './controllers/versionController';
import { csrfGuard } from './middleware/csrfGuard';
import { errorHandler } from './middleware/errorHandler';
import {
  clientIpKey,
  loginAccountKey,
  RateLimiter,
  sessionUserKey,
} from './middleware/rateLimit';
import { createRequireAuth } from './middleware/requireAuth';
import { AiRequestModel } from './models/aiRequestModel';
import { AiSettingsModel } from './models/aiSettingsModel';
import { CadAssetModel } from './models/cadAssetModel';
import { ImageModel } from './models/imageModel';
import { MeshAiSettingsModel } from './models/meshAiSettingsModel';
import { ProjectModel } from './models/projectModel';
import type { StorageQuotas } from './models/storageQuotas';
import { UserModel } from './models/userModel';
import { VersionModel } from './models/versionModel';
import { createAiRouter } from './routes/aiRoutes';
import { createAuthRouter } from './routes/authRoutes';
import { createCadAssetRouter, createProjectCadAssetRouter } from './routes/cadAssetRoutes';
import { createExploreRouter } from './routes/exploreRoutes';
import { createImageAssetRouter, createProjectImageRouter } from './routes/imageRoutes';
import { createMeshAiSettingsRouter, createProjectMeshAiRouter } from './routes/meshAiRoutes';
import { createProjectRouter } from './routes/projectRoutes';
import { createSettingsRouter } from './routes/settingsRoutes';
import { createThumbnailRouter } from './routes/thumbnailRoutes';
import { AiService } from './services/aiService';
import { CryptoService } from './services/cryptoService';
import { MeshAiService } from './services/meshAiService';
import { ScadParser } from './services/scadParser';
import {
  createPinnedSafeFetch,
  defaultDnsLookup,
  type DnsLookupFn,
} from './services/urlSafety';
import { getSessionCookieOptions } from './sessionHelpers';

const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ONE_MINUTE_MS = 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * ONE_MINUTE_MS;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const DEFAULT_MESH_AI_TIMEOUT_MS = 300000;
const DEFAULT_MESH_AI_POLL_INTERVAL_MS = 2000;

const API_PRODUCTION_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";
const SPA_DOCUMENT_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

interface AppOptions {
  pool: Pool;
  sessionSecret: string;
  encryptionKey: string;
  aiTimeoutMs: number;
  aiFetch?: typeof fetch;
  meshAiTimeoutMs?: number;
  meshAiPollIntervalMs?: number;
  meshAiFetch?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  trustProxy?: number | boolean;
  disableRateLimit?: boolean;
  serveStaticDir?: string;
  quotas?: StorageQuotas;
}

interface ManagedApp {
  app: Express;
  close(): void;
}

export function createManagedApp(options: AppOptions): ManagedApp {
  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy !== undefined && options.trustProxy !== false) {
    app.set('trust proxy', options.trustProxy);
  }

  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    res.set('Content-Security-Policy', "frame-ancestors 'none'");
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.NODE_ENV === 'production') {
      res.set('Content-Security-Policy', API_PRODUCTION_CSP);
    }
    next();
  });

  app.use('/api', csrfGuard);
  app.use(express.json({ limit: '1mb' }));

  const PgSessionStore = connectPgSimple(session);
  const sessionStore = new PgSessionStore({
    pool: options.pool,
    tableName: 'session',
    createTableIfMissing: false,
    pruneSessionInterval: options.disableRateLimit === true ? false : undefined,
  });
  app.use(
    session({
      store: sessionStore,
      secret: options.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        ...getSessionCookieOptions(),
        maxAge: SESSION_MAX_AGE_MS,
      },
    }),
  );

  const rateLimitDisabled = options.disableRateLimit === true;
  const signupRateLimit = new RateLimiter(
    ONE_HOUR_MS,
    10,
    'Too many signup attempts; please try again later',
  ).middleware(clientIpKey, rateLimitDisabled);
  const loginIpRateLimit = new RateLimiter(
    FIFTEEN_MINUTES_MS,
    30,
    'Too many login attempts; please try again later',
  ).middleware(clientIpKey, rateLimitDisabled);
  const loginAccountRateLimit = new RateLimiter(
    FIFTEEN_MINUTES_MS,
    10,
    'Too many login attempts for this account; please try again later',
  ).middleware(loginAccountKey, rateLimitDisabled);
  const writeRateLimit = new RateLimiter(
    ONE_MINUTE_MS,
    30,
    'Too many upload or write requests; please slow down',
  ).middleware(sessionUserKey, rateLimitDisabled);
  const aiRateLimit = new RateLimiter(
    ONE_MINUTE_MS,
    15,
    'Too many AI requests; please try again in a minute',
  ).middleware(sessionUserKey, rateLimitDisabled);

  const userModel = new UserModel(options.pool);
  const requireAuth = createRequireAuth(userModel);
  const authController = new AuthController(userModel);
  app.use(
    '/api/auth',
    createAuthRouter(
      authController,
      requireAuth,
      signupRateLimit,
      loginIpRateLimit,
      loginAccountRateLimit,
    ),
  );

  const scadParser = new ScadParser();
  const versionModel = new VersionModel(options.pool, scadParser, options.quotas);
  const projectModel = new ProjectModel(options.pool, versionModel, scadParser, options.quotas);
  const projectController = new ProjectController(projectModel);
  const versionController = new VersionController(projectModel, versionModel);
  const exploreController = new ExploreController(projectModel);
  app.use(
    '/api/projects',
    createProjectRouter(projectController, versionController, requireAuth, writeRateLimit),
  );
  app.use('/api/explore', createExploreRouter(exploreController));
  app.use('/api/versions', createThumbnailRouter(versionController));

  const imageModel = new ImageModel(options.pool, options.quotas);
  const imageController = new ImageController(imageModel, projectModel);
  app.use(
    '/api/projects',
    createProjectImageRouter(imageController, requireAuth, writeRateLimit),
  );
  app.use(
    '/api/images',
    createImageAssetRouter(imageController, requireAuth, writeRateLimit),
  );

  const cadAssetModel = new CadAssetModel(options.pool, options.quotas);
  const cadAssetController = new CadAssetController(cadAssetModel, projectModel);
  app.use(
    '/api/projects',
    createProjectCadAssetRouter(cadAssetController, requireAuth, writeRateLimit),
  );
  app.use(
    '/api/cad-assets',
    createCadAssetRouter(cadAssetController, requireAuth, writeRateLimit),
  );

  const cryptoService = new CryptoService(options.encryptionKey);
  const aiSettingsModel = new AiSettingsModel(options.pool, cryptoService);
  const aiRequestModel = new AiRequestModel(options.pool);
  const effectiveDnsLookup = options.dnsLookup === undefined ? defaultDnsLookup : options.dnsLookup;
  let effectiveAiFetch: typeof fetch;
  let serviceDnsLookup: DnsLookupFn | null;
  if (options.aiFetch === undefined) {
    effectiveAiFetch = createPinnedSafeFetch(effectiveDnsLookup);
    serviceDnsLookup = effectiveDnsLookup;
  } else {
    effectiveAiFetch = options.aiFetch;
    serviceDnsLookup = options.dnsLookup === undefined ? null : options.dnsLookup;
  }
  const aiService = new AiService(effectiveAiFetch, options.aiTimeoutMs, serviceDnsLookup);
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
  app.use('/api/settings/ai', createSettingsRouter(settingsController, requireAuth, aiRateLimit));
  app.use('/api/projects', createAiRouter(aiController, requireAuth, aiRateLimit));

  const meshAiSettingsModel = new MeshAiSettingsModel(options.pool, cryptoService);
  let effectiveMeshAiFetch: typeof fetch;
  let meshServiceDnsLookup: DnsLookupFn | null;
  if (options.meshAiFetch === undefined) {
    effectiveMeshAiFetch = createPinnedSafeFetch(effectiveDnsLookup);
    meshServiceDnsLookup = effectiveDnsLookup;
  } else {
    effectiveMeshAiFetch = options.meshAiFetch;
    meshServiceDnsLookup = options.dnsLookup === undefined ? null : options.dnsLookup;
  }
  const meshAiTimeoutMs =
    options.meshAiTimeoutMs === undefined ? DEFAULT_MESH_AI_TIMEOUT_MS : options.meshAiTimeoutMs;
  const meshAiPollIntervalMs =
    options.meshAiPollIntervalMs === undefined
      ? DEFAULT_MESH_AI_POLL_INTERVAL_MS
      : options.meshAiPollIntervalMs;
  const meshAiService = new MeshAiService(
    effectiveMeshAiFetch,
    meshAiTimeoutMs,
    meshAiPollIntervalMs,
    meshServiceDnsLookup,
  );
  const meshAiController = new MeshAiController(
    projectModel,
    versionModel,
    imageModel,
    cadAssetModel,
    meshAiSettingsModel,
    aiRequestModel,
    meshAiService,
  );
  app.use(
    '/api/settings/mesh-ai',
    createMeshAiSettingsRouter(meshAiController, requireAuth, aiRateLimit),
  );
  app.use('/api/projects', createProjectMeshAiRouter(meshAiController, requireAuth, aiRateLimit));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (options.serveStaticDir !== undefined) {
    const staticDir = options.serveStaticDir;
    const indexHtmlPath = join(staticDir, 'index.html');
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api')) {
        res.set('Content-Security-Policy', SPA_DOCUMENT_CSP);
      }
      next();
    });
    app.use(express.static(staticDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        next();
        return;
      }
      res.set('Content-Security-Policy', SPA_DOCUMENT_CSP);
      res.sendFile(indexHtmlPath);
    });
  }

  app.use(errorHandler);

  return {
    app,
    close(): void {
      sessionStore.close();
    },
  };
}

export function createApp(options: AppOptions): Express {
  return createManagedApp(options).app;
}
