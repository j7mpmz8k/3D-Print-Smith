import { Router, type RequestHandler } from 'express';
import { AiController } from '../controllers/aiController';

export function createAiRouter(
  aiController: AiController,
  requireAuth: RequestHandler,
  aiRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.post('/:projectId/ai', requireAuth, aiRateLimit, aiController.generate);

  return router;
}
