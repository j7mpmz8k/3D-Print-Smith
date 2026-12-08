import type { RequestHandler } from 'express';
import multer from 'multer';
import { BadRequestError, PayloadTooLargeError } from '../errors';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const MAX_CAD_ASSET_BYTES = 25 * 1024 * 1024;

function createUploadLimits(fileSize: number): multer.Options {
  return {
    storage: multer.memoryStorage(),
    limits: {
      fileSize,
      files: 1,
      fields: 10,
      fieldSize: 1024,
      fieldNameSize: 64,
      parts: 12,
    },
  };
}

// multer signals failures through its next() callback, so wrapping it here
// keeps parser errors out of the generic 500 path: an oversized file becomes
// 413, and every other multer/busboy failure (missing boundary, truncated
// stream, malformed part header) is a client-side 400.
function createSingleUploadMiddleware(
  handler: RequestHandler,
  tooLargeMessage: string,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, (err?: unknown) => {
      if (err === undefined) {
        next();
        return;
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        next(new PayloadTooLargeError(tooLargeMessage));
        return;
      }
      next(new BadRequestError('Invalid file upload'));
    });
  };
}

const imageMulter = multer(createUploadLimits(MAX_UPLOAD_BYTES));
const thumbnailMulter = multer(createUploadLimits(MAX_THUMBNAIL_BYTES));
const cadAssetMulter = multer(createUploadLimits(MAX_CAD_ASSET_BYTES));

export const uploadImage = createSingleUploadMiddleware(
  imageMulter.single('file'),
  'File is too large (maximum 10 MB)',
);

export const thumbnailUpload = createSingleUploadMiddleware(
  thumbnailMulter.single('thumbnail'),
  'Thumbnail is too large (maximum 2 MB)',
);

export const cadThumbnailUpload = createSingleUploadMiddleware(
  thumbnailMulter.single('file'),
  'Thumbnail is too large (maximum 2 MB)',
);

export const cadAssetUpload = createSingleUploadMiddleware(
  cadAssetMulter.single('file'),
  'CAD file is too large (maximum 25 MB)',
);
