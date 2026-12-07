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
import {
  decodeMultipartFilename,
  parsePositiveIntId,
  requireSessionUserId,
  setBinaryAssetCacheHeaders,
} from './requestHelpers';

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
}
