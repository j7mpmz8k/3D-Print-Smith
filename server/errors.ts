interface AiGenerationFailureMetadata {
  rawResponse: string | null;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export class AppError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
  }
}

export class BadRequestError extends AppError {
  constructor(message: string) {
    super(400, message);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string) {
    super(401, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string) {
    super(403, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(404, message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, message);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message: string) {
    super(413, message);
  }
}

export class TooManyRequestsError extends AppError {
  retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(429, message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class UpstreamError extends AppError {
  constructor(message: string) {
    super(502, message);
  }
}

export class AiGenerationError extends UpstreamError {
  rawResponse: string | null;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;

  constructor(message: string, metadata: AiGenerationFailureMetadata) {
    super(message);
    this.rawResponse = metadata.rawResponse;
    this.durationMs = metadata.durationMs;
    this.promptTokens = metadata.promptTokens;
    this.completionTokens = metadata.completionTokens;
  }
}

export class GatewayTimeoutError extends AppError {
  constructor(message: string) {
    super(504, message);
  }
}
