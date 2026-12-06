import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors';

function bodyParserErrorType(err: Error): string | null {
  if (typeof err !== 'object' || err === null || !('type' in err)) {
    return null;
  }
  const errorType: unknown = err.type;
  if (typeof errorType !== 'string') {
    return null;
  }
  return errorType;
}

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const errorType = bodyParserErrorType(err);
  switch (errorType) {
    case 'entity.parse.failed':
      res.status(400).json({ error: 'Request body must be valid JSON' });
      return;
    case 'entity.too.large':
      res.status(413).json({ error: 'Request body is too large' });
      return;
    default:
      break;
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
}
