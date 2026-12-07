import { Router, type RequestHandler } from 'express';
import { SettingsController } from '../controllers/settingsController';
import { aiModelsCsrfGuard } from '../middleware/csrfGuard';

export function createSettingsRouter(
  settingsController: SettingsController,
  requireAuth: RequestHandler,
  aiRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/', requireAuth, settingsController.get);
  router.put('/', requireAuth, settingsController.upsert);
  router.delete('/key', requireAuth, settingsController.deleteKey);
  router.post('/test', requireAuth, aiRateLimit, settingsController.testConnection);
  router.get('/models', aiModelsCsrfGuard, requireAuth, aiRateLimit, settingsController.listModels);
  router.get('/usage', requireAuth, settingsController.getUsage);

  return router;
}
