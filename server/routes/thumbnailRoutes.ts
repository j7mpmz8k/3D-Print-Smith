import { Router } from 'express';
import { VersionController } from '../controllers/versionController';

export function createThumbnailRouter(versionController: VersionController): Router {
  const router = Router();

  router.get('/:versionId/thumbnail', versionController.getThumbnail);

  return router;
}
