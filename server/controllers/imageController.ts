import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, NotFoundError } from '../errors';
import { ImageModel } from '../models/imageModel';
import { ProjectModel } from '../models/projectModel';
import { inspectImageBuffer } from '../services/imageHeader';
import {
  decodeMultipartFilename,
  parsePositiveIntId,
  requireSessionUserId,
  setBinaryAssetCacheHeaders,
} from './requestHelpers';

const MAX_FILENAME_LENGTH = 255;
const MAX_BODY_ID = 2147483647;
const BODY_ID_PATTERN = /^[1-9]\d*$/;

function validateFilename(rawFilename: string): string {
  const filename = rawFilename.trim();
  if (filename.length < 1 || filename.length > MAX_FILENAME_LENGTH) {
    throw new BadRequestError('Filename must be between 1 and 255 characters');
  }
  for (const char of filename) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      throw new BadRequestError('Filename contains invalid characters');
    }
  }
  return filename;
}

// Multipart text fields always arrive as strings; anything else (empty,
// non-numeric, oversized, or a repeated field) is a client error, not a 404.
function parseDerivedFromImageId(value: unknown): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string' || !BODY_ID_PATTERN.test(value) || Number(value) > MAX_BODY_ID) {
    throw new BadRequestError('derivedFromImageId must be a positive integer');
  }
  return Number(value);
}

export class ImageController {
  private imageModel: ImageModel;
  private projectModel: ProjectModel;

  constructor(imageModel: ImageModel, projectModel: ProjectModel) {
    this.imageModel = imageModel;
    this.projectModel = projectModel;
  }

  listForProject = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.getViewable(projectId, req.session.userId);
      const images = await this.imageModel.listForProject(projectId);
      res.status(200).json({ images });
    } catch (err) {
      next(err);
    }
  };

  // Runs before uploadImage so invalid route IDs and non-owners get a uniform
  // 404 before multer parses or buffers the multipart body in memory.
  verifyUploadTarget = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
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
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      await this.projectModel.getOwned(projectId, userId);

      const file = req.file;
      if (file === undefined) {
        throw new BadRequestError('A file field is required');
      }
      const filename = validateFilename(decodeMultipartFilename(file.originalname));

      const body = req.body as Record<string, unknown> | undefined;
      const derivedFromRaw = body === undefined ? undefined : body.derivedFromImageId;
      const derivedFromImageId = parseDerivedFromImageId(derivedFromRaw);
      if (derivedFromImageId !== null) {
        const belongsToProject = await this.imageModel.existsInProject(derivedFromImageId, projectId);
        if (!belongsToProject) {
          throw new BadRequestError('derivedFromImageId does not belong to this project');
        }
      }

      // MIME type and pixel geometry always come from the binary header so a
      // spoofed Content-Type or width/height form field can never be stored.
      const header = inspectImageBuffer(file.buffer);
      const image = await this.imageModel.create({
        projectId,
        derivedFromImageId,
        originalFilename: filename,
        mimeType: header.mimeType,
        width: header.width,
        height: header.height,
        data: file.buffer,
      });
      res.status(201).json({ image });
    } catch (err) {
      next(err);
    }
  };

  getBinary = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const imageId = parsePositiveIntId(req.params.imageId, 'Image');
      const projectId = await this.imageModel.getProjectIdById(imageId);
      // Verify project viewability before loading up to 10 MB of image bytes,
      // and normalize NotFoundError so private images cannot be distinguished
      // from nonexistent image IDs.
      let visibility: 'private' | 'public';
      try {
        const project = await this.projectModel.getViewable(projectId, req.session.userId);
        visibility = project.visibility;
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('Image not found');
        }
        throw err;
      }
      const image = await this.imageModel.getBinaryById(imageId);
      res.status(200);
      res.set('Content-Type', image.mimeType);
      setBinaryAssetCacheHeaders(res, visibility, 3600);
      res.set('X-Content-Type-Options', 'nosniff');
      res.send(image.data);
    } catch (err) {
      next(err);
    }
  };

  destroy = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const imageId = parsePositiveIntId(req.params.imageId, 'Image');
      const projectId = await this.imageModel.getProjectIdById(imageId);
      // Normalize NotFoundError so private or foreign images cannot be
      // distinguished from nonexistent image IDs.
      try {
        await this.projectModel.getOwned(projectId, userId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError('Image not found');
        }
        throw err;
      }
      await this.imageModel.delete(imageId, projectId);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  };
}