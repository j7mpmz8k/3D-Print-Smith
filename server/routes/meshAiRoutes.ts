import { Router, type RequestHandler } from 'express';
import { MeshAiController } from '../controllers/meshAiController';

export function createMeshAiSettingsRouter(
  meshAiController: MeshAiController,
  requireAuth: RequestHandler,
  aiRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/', requireAuth, meshAiController.getSettings);
  router.put('/', requireAuth, meshAiController.upsertSettings);
  router.delete('/key', requireAuth, meshAiController.deleteKey);
  router.post('/test', requireAuth, aiRateLimit, meshAiController.testConnection);

  return router;
}

export function createProjectMeshAiRouter(
  meshAiController: MeshAiController,
  requireAuth: RequestHandler,
  aiRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.post('/:projectId/mesh-ai', requireAuth, aiRateLimit, meshAiController.generate);

  return router;
}
