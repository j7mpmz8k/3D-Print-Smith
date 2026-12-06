import { Router, type RequestHandler } from 'express';
import { SettingsController } from '../controllers/settingsController';

export function createSettingsRouter(
  settingsController: SettingsController,
  requireAuth: RequestHandler,
): Router {
  const router = Router();

  router.get('/', requireAuth, settingsController.get);
  router.put('/', requireAuth, settingsController.upsert);
  router.delete('/key', requireAuth, settingsController.deleteKey);
  router.post('/test', requireAuth, settingsController.testConnection);
  router.get('/models', requireAuth, settingsController.listModels);
  router.get('/usage', requireAuth, settingsController.getUsage);

  return router;
}
