import { Router, type RequestHandler } from 'express';
import { AuthController } from '../controllers/authController';

export function createAuthRouter(
  authController: AuthController,
  requireAuth: RequestHandler,
): Router {
  const router = Router();
  router.post('/signup', authController.signup);
  router.post('/login', authController.login);
  router.post('/logout', requireAuth, authController.logout);
  router.get('/me', authController.me);
  return router;
}
