import { Router } from 'express';
import { ExploreController } from '../controllers/exploreController';

export function createExploreRouter(exploreController: ExploreController): Router {
  const router = Router();

  router.get('/', exploreController.list);

  return router;
}
