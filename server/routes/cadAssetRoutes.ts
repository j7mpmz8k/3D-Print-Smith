import { Router, type RequestHandler } from 'express';
import { CadAssetController } from '../controllers/cadAssetController';
import { cadAssetUpload, cadThumbnailUpload } from '../middleware/upload';

export function createProjectCadAssetRouter(
  cadAssetController: CadAssetController,
  requireAuth: RequestHandler,
  writeRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/:projectId/cad-assets', cadAssetController.listForProject);
  // verifyCadUploadTarget runs before multer so invalid route IDs and
  // non-owners get a uniform 404 without buffering up to 25 MB first.
  router.post(
    '/:projectId/cad-assets',
    requireAuth,
    writeRateLimit,
    cadAssetController.verifyCadUploadTarget,
    cadAssetUpload,
    cadAssetController.uploadForProject,
  );

  return router;
}

export function createCadAssetRouter(
  cadAssetController: CadAssetController,
  requireAuth: RequestHandler,
  writeRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/:cadAssetId', cadAssetController.getBinary);
  router.get('/:cadAssetId/thumbnail', cadAssetController.getThumbnail);
  router.put(
    '/:cadAssetId/thumbnail',
    requireAuth,
    writeRateLimit,
    cadAssetController.verifyCadThumbnailTarget,
    cadThumbnailUpload,
    cadAssetController.uploadThumbnail,
  );
  router.delete('/:cadAssetId', requireAuth, writeRateLimit, cadAssetController.destroy);

  return router;
}
