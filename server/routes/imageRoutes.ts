import { Router, type RequestHandler } from 'express';
import { ImageController } from '../controllers/imageController';
import { uploadImage } from '../middleware/upload';

export function createProjectImageRouter(
  imageController: ImageController,
  requireAuth: RequestHandler,
): Router {
  const router = Router();

  router.get('/:projectId/images', imageController.listForProject);
  router.post('/:projectId/images', requireAuth, uploadImage, imageController.uploadForProject);

  return router;
}

export function createImageAssetRouter(imageController: ImageController): Router {
  const router = Router();

  router.get('/:imageId', imageController.getBinary);

  return router;
}