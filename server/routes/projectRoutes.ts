import { Router, type RequestHandler } from 'express';
import { ProjectController } from '../controllers/projectController';
import { VersionController } from '../controllers/versionController';
import { thumbnailUpload } from '../middleware/upload';

export function createProjectRouter(
  projectController: ProjectController,
  versionController: VersionController,
  requireAuth: RequestHandler,
  writeRateLimit: RequestHandler,
): Router {
  const router = Router();

  router.get('/', requireAuth, projectController.list);
  router.post('/', requireAuth, projectController.create);
  router.get('/:projectId', projectController.get);
  router.patch('/:projectId', requireAuth, projectController.patch);
  router.delete('/:projectId', requireAuth, projectController.destroy);
  router.post('/:projectId/remix', requireAuth, writeRateLimit, projectController.remix);

  router.get('/:projectId/versions', versionController.list);
  router.get('/:projectId/versions/:versionId', versionController.get);
  router.post('/:projectId/versions', requireAuth, versionController.create);
  router.post('/:projectId/versions/:versionId/restore', requireAuth, versionController.restore);
  router.put(
    '/:projectId/versions/:versionId/thumbnail',
    requireAuth,
    writeRateLimit,
    versionController.verifyThumbnailTarget,
    thumbnailUpload,
    versionController.uploadThumbnail,
  );

  return router;
}
