import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { TooManyRequestsError } from '../errors';

const MAX_TRACKED_KEYS = 10000;

interface RateLimitCheck {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export class RateLimiter {
  private windowMs: number;
  private maxRequests: number;
  private message: string;
  private buckets: Map<string, number[]>;
  private lastPruneMs: number;

  constructor(windowMs: number, maxRequests: number, message: string) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.message = message;
    this.buckets = new Map<string, number[]>();
    this.lastPruneMs = Date.now();
  }

  consume(key: string): RateLimitCheck {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    if (now - this.lastPruneMs >= this.windowMs || this.buckets.size >= MAX_TRACKED_KEYS) {
      this.pruneExpired(cutoff);
      this.lastPruneMs = now;
    }

    const existing = this.buckets.get(key);
    const active: number[] = [];
    if (existing !== undefined) {
      for (const timestamp of existing) {
        if (timestamp > cutoff) {
          active.push(timestamp);
        }
      }
    }

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    if (this.buckets.size >= MAX_TRACKED_KEYS && !this.buckets.has(key)) {
      const firstKey = this.buckets.keys().next();
      if (!firstKey.done) {
        this.buckets.delete(firstKey.value);
      }
    }

    active.push(now);
    this.buckets.set(key, active);
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: this.maxRequests - active.length,
      retryAfterSeconds: 0,
    };
  }

  middleware(keyFn: (req: Request) => string, disabled: boolean): RequestHandler {
    if (disabled) {
      return (_req: Request, _res: Response, next: NextFunction): void => {
        next();
      };
    }
    return (req: Request, res: Response, next: NextFunction): void => {
      const check = this.consume(keyFn(req));
      res.set('RateLimit-Limit', String(check.limit));
      res.set('RateLimit-Remaining', String(check.remaining));
      if (!check.allowed) {
        next(new TooManyRequestsError(this.message, check.retryAfterSeconds));
        return;
      }
      next();
    };
  }

  private pruneExpired(cutoff: number): void {
    for (const [key, timestamps] of this.buckets.entries()) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}

export function clientIpKey(req: Request): string {
  const ip = req.ip;
  return ip === undefined || ip.length === 0 ? 'unknown' : ip;
}

export function sessionUserKey(req: Request): string {
  const userId = req.session.userId;
  if (userId !== undefined) {
    return `user:${userId}`;
  }
  return `ip:${clientIpKey(req)}`;
}

export function loginAccountKey(req: Request): string {
  const body = req.body as Record<string, unknown> | undefined;
  let normalizedUsername = '';
  if (body !== undefined && typeof body.username === 'string') {
    normalizedUsername = body.username.normalize('NFC').trim().toLowerCase();
  }
  return `${clientIpKey(req)}:${normalizedUsername}`;
}
