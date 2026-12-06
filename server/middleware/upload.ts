import type { RequestHandler } from 'express';
import multer from 'multer';
import { BadRequestError, PayloadTooLargeError } from '../errors';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

const singleFileUpload = upload.single('file');

// multer signals failures through its next() callback, so wrapping it here
// keeps MulterErrors out of the generic 500 path: an oversized file becomes
// 413 and any other multer failure becomes a client-side 400.
export const uploadImage: RequestHandler = (req, res, next) => {
  singleFileUpload(req, res, (err?: unknown) => {
    if (err === undefined) {
      next();
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        next(new PayloadTooLargeError('File is too large (maximum 10 MB)'));
        return;
      }
      next(new BadRequestError('Invalid file upload'));
      return;
    }
    if (err instanceof Error) {
      next(err);
      return;
    }
    next(new Error('File upload failed'));
  });
};