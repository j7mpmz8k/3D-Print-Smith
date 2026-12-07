import { Router, type RequestHandler } from 'express';
import { AuthController } from '../controllers/authController';

export function createAuthRouter(
  authController: AuthController,
  requireAuth: RequestHandler,
  signupRateLimit: RequestHandler,
  loginIpRateLimit: RequestHandler,
  loginAccountRateLimit: RequestHandler,
): Router {
  const router = Router();
  router.post('/signup', signupRateLimit, authController.signup);
  router.post('/login', loginIpRateLimit, loginAccountRateLimit, authController.login);
  router.post('/logout', requireAuth, authController.logout);
  router.get('/me', authController.me);
  return router;
}
