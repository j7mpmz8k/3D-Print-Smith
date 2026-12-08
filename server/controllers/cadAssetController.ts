import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, NotFoundError } from '../errors';
import { CadAssetModel } from '../models/cadAssetModel';
import { ProjectModel } from '../models/projectModel';
import {
  validateCadBuffer,
  validateCadFormatPair,
  validateCadSourceFormat,
  validateCadStoredFormat,
} from '../services/cadValidation';
import { inspectImageBuffer } from '../services/imageHeader';
import {
  decodeMultipartFilename,
  parsePositiveIntId,
  requireSessionUserId,
  setBinaryAssetCacheHeaders,
} from './requestHelpers';

const MAX_THUMBNAIL_DIMENSION = 2048;

export class CadAssetController {
  private cadAssetModel: CadAssetModel;
  private projectModel: ProjectModel;

  constructor(cadAssetModel: CadAssetModel, projectModel: ProjectModel) {
    this.cadAssetModel = cadAssetModel;
    this.projectModel = projectModel;
  }

  listForProject = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.getViewable(projectId, req.session.userId);
      const cadAssets = await this.cadAssetModel.listForProject(projectId);
      res.status(200).json({ cadAssets });
    } catch (err) {
      next(err);
    }
  };

  // Runs before cadAssetUpload so invalid route IDs and non-owners get a
  // uniform 404 before multer parses or buffers up to 25 MB in memory.
  verifyCadUploadTarget = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.getOwned(projectId, userId);
      next();
    } catch (err) {
      next(err);
    }
  };

  uploadForProject = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');

      const file = req.file;
      if (file === undefined) {
        throw new BadRequestError('A file field is required');
      }

      const body = req.body as Record<string, unknown> | undefined;
      const rawStoredFormat = body === undefined ? undefined : body.storedFormat;
      const rawSourceFormat = body === undefined ? undefined : body.sourceFormat;
      if (typeof rawStoredFormat !== 'string' || typeof rawSourceFormat !== 'string') {
        throw new BadRequestError('storedFormat and sourceFormat are required');
      }

      const storedFormat = validateCadStoredFormat(rawStoredFormat);
      const sourceFormat = validateCadSourceFormat(rawSourceFormat);
      validateCadFormatPair(sourceFormat, storedFormat);
      const validated = validateCadBuffer(file.buffer, storedFormat);
      const originalFilename = decodeMultipartFilename(file.originalname);

      const cadAsset = await this.cadAssetModel.create({
        projectId,
        originalFilename,
        sourceFormat,
        storedFormat: validated.storedFormat,
        mimeType: validated.mimeType,
        triangleCount: validated.triangleCount,
        bboxMinX: validated.bboxMinX,
        bboxMinY: validated.bboxMinY,
        bboxMinZ: validated.bboxMinZ,
        bboxMaxX: validated.bboxMaxX,
        bboxMaxY: validated.bboxMaxY,
        bboxMaxZ: validated.bboxMaxZ,
        sizeX: validated.sizeX,
        sizeY: validated.sizeY,
        sizeZ: validated.sizeZ,
        data: file.buffer,
      });

      res.status(201).json({ cadAsset });
    } catch (err) {
      next(err);
    }
  };

  getBinary = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const cadAssetId = parsePositiveIntId(req.params.cadAssetId, 'CAD asset');
      const projectId = await this.cadAssetModel.getProjectIdById(cadAssetId);
      // Verify project viewability before loading up to 25 MB of binary bytes,
      // and normalize NotFoundError so private CAD assets cannot be
      // distinguished from nonexistent IDs.
      let visibility: 'private' | 'public';
      try {
        const project = await this.projectModel.getViewable(projectId, req.session.userId);
        visibility = project.visibility;
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('CAD asset not found');
        }
        throw err;
      }

      const asset = await this.cadAssetModel.getBinaryById(cadAssetId);
      res.status(200);
      res.set('Content-Type', 'application/octet-stream');
      res.set(
        'Content-Disposition',
        `attachment; filename="cad_${asset.cadAssetId}.${asset.storedFormat}"`,
      );
      res.set('X-Content-Type-Options', 'nosniff');
      setBinaryAssetCacheHeaders(res, visibility, 60);
      res.send(asset.data);
    } catch (err) {
      next(err);
    }
  };

  getThumbnail = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      let cadAssetId: number;
      let projectId: number;
      try {
        cadAssetId = parsePositiveIntId(req.params.cadAssetId, 'Thumbnail');
        projectId = await this.cadAssetModel.getProjectIdById(cadAssetId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('Thumbnail not found');
        }
        throw err;
      }

      let visibility: 'private' | 'public';
      try {
        const project = await this.projectModel.getViewable(projectId, req.session.userId);
        visibility = project.visibility;
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('Thumbnail not found');
        }
        throw err;
      }

      const thumbnailPng = await this.cadAssetModel.getThumbnailById(cadAssetId);
      if (thumbnailPng === null) {
        throw new NotFoundError('Thumbnail not found');
      }

      res.status(200);
      res.set('Content-Type', 'image/png');
      res.set('X-Content-Type-Options', 'nosniff');
      setBinaryAssetCacheHeaders(res, visibility, 60);
      res.send(thumbnailPng);
    } catch (err) {
      next(err);
    }
  };

  // Runs before cadThumbnailUpload so invalid route IDs, missing assets, and
  // non-owners get a uniform 404 before multer buffers up to 2 MB in memory.
  verifyCadThumbnailTarget = async (
    req: Request,
    _res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const cadAssetId = parsePositiveIntId(req.params.cadAssetId, 'CAD asset');
      const projectId = await this.cadAssetModel.getProjectIdById(cadAssetId);
      try {
        await this.projectModel.getOwned(projectId, userId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('CAD asset not found');
        }
        throw err;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  uploadThumbnail = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const cadAssetId = parsePositiveIntId(req.params.cadAssetId, 'CAD asset');

      const file = req.file;
      if (file === undefined) {
        throw new BadRequestError('A file field is required');
      }
      const header = inspectImageBuffer(file.buffer);
      if (header.mimeType !== 'image/png') {
        throw new BadRequestError('Thumbnail must be a PNG image');
      }
      if (header.width > MAX_THUMBNAIL_DIMENSION || header.height > MAX_THUMBNAIL_DIMENSION) {
        throw new BadRequestError(
          `Thumbnail dimensions must not exceed ${MAX_THUMBNAIL_DIMENSION} pixels`,
        );
      }

      await this.cadAssetModel.setThumbnail(cadAssetId, userId, file.buffer);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };

  destroy = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const cadAssetId = parsePositiveIntId(req.params.cadAssetId, 'CAD asset');
      const projectId = await this.cadAssetModel.getProjectIdById(cadAssetId);
      try {
        await this.projectModel.getOwned(projectId, userId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('CAD asset not found');
        }
        throw err;
      }
      await this.cadAssetModel.delete(cadAssetId, projectId);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };
}
