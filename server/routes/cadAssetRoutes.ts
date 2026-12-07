import { Router, type RequestHandler } from 'express';
import { CadAssetController } from '../controllers/cadAssetController';
import { cadAssetUpload } from '../middleware/upload';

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

export function createCadAssetRouter(cadAssetController: CadAssetController): Router {
  const router = Router();

  router.get('/:cadAssetId', cadAssetController.getBinary);

  return router;
}
