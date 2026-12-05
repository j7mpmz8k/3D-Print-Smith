import { Router } from 'express';
import { AuthController } from '../controllers/authController';
import { requireAuth } from '../middleware/requireAuth';

export function createAuthRouter(authController: AuthController): Router {
  const router = Router();
  router.post('/signup', authController.signup);
  router.post('/login', authController.login);
  router.post('/logout', requireAuth, authController.logout);
  router.get('/me', authController.me);
  return router;
}
