import { Router, type RequestHandler } from 'express';
import { ImageController } from '../controllers/imageController';
import { uploadImage } from '../middleware/upload';

export function createProjectImageRouter(
  imageController: ImageController,
  requireAuth: RequestHandler,
  writeRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/:projectId/images', imageController.listForProject);
  // verifyUploadTarget runs before multer so invalid route IDs and non-owners
  // get a uniform 404 without buffering the multipart body in memory first.
  router.post(
    '/:projectId/images',
    requireAuth,
    writeRateLimit,
    imageController.verifyUploadTarget,
    uploadImage,
    imageController.uploadForProject,
  );

  return router;
}

export function createImageAssetRouter(
  imageController: ImageController,
  requireAuth: RequestHandler,
  writeRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/:imageId', imageController.getBinary);
  router.delete('/:imageId', requireAuth, writeRateLimit, imageController.destroy);

  return router;
}