import type { NextFunction, Request, Response } from 'express';
import { AppError, TooManyRequestsError } from '../errors';

const MIN_CLIENT_ERROR_STATUS = 400;
const MAX_CLIENT_ERROR_STATUS = 499;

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

function clientErrorStatus(value: unknown): number | null {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_CLIENT_ERROR_STATUS &&
    value <= MAX_CLIENT_ERROR_STATUS
  ) {
    return value;
  }
  return null;
}

// body-parser and zlib failures (http-errors instances) carry an integer
// status/statusCode; only 4xx values are safe to forward to the client as-is.
function httpErrorStatus(err: Error): number | null {
  if ('statusCode' in err) {
    const statusCode = clientErrorStatus(err.statusCode);
    if (statusCode !== null) {
      return statusCode;
    }
  }
  if ('status' in err) {
    const status = clientErrorStatus(err.status);
    if (status !== null) {
      return status;
    }
  }
  return null;
}

export function errorHandler(err: Error, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof AppError) {
    if (err instanceof TooManyRequestsError) {
      res.set('Retry-After', String(err.retryAfterSeconds));
    }
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  if (err instanceof URIError) {
    res.status(400).json({ error: 'Invalid request URL' });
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
    case 'charset.unsupported':
    case 'encoding.unsupported':
      res.status(415).json({ error: 'Request body encoding is not supported' });
      return;
    default:
      break;
  }
  const status = httpErrorStatus(err);
  if (status !== null) {
    // Keep the message generic: raw zlib/http-errors text must never leak.
    res.status(status).json({ error: 'Invalid request body' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
}
