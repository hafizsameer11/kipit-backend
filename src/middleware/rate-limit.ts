import type { NextFunction, Request, Response } from "express";
import { redis } from "../lib/redis.js";
import { AppError } from "../lib/errors.js";

export type RateLimitOptions = {
  /** Redis key prefix, e.g. auth:login */
  prefix: string;
  /** Max hits in the window */
  limit: number;
  /** Window length in seconds */
  windowSec: number;
  /**
   * Extra key dimension (email / OTP target). When set, both IP and this key are limited.
   * Return empty/undefined to skip the account bucket for that request.
   */
  accountKey?: (req: Request) => string | undefined;
};

function clientIp(req: Request): string {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) {
    return xf.split(",")[0]!.trim();
  }
  if (Array.isArray(xf) && xf[0]) return String(xf[0]).split(",")[0]!.trim();
  return req.ip || req.socket.remoteAddress || "unknown";
}

function normalizeAccount(raw: string | undefined): string | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v || v.length < 3) return undefined;
  return v.slice(0, 180);
}

async function hit(key: string, limit: number, windowSec: number): Promise<{
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}> {
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, windowSec);
  }
  const ttl = await redis.ttl(key);
  const retryAfterSec = ttl > 0 ? ttl : windowSec;
  return { allowed: count <= limit, count, retryAfterSec };
}

/**
 * Redis sliding fixed-window limiter.
 * Fails open if Redis is unavailable (auth still has PIN/OTP/login locks).
 */
export function rateLimit(opts: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const ip = clientIp(req);
    const account = normalizeAccount(opts.accountKey?.(req));
    const buckets = [
      { key: `rl:${opts.prefix}:ip:${ip}`, label: "ip" as const },
      ...(account
        ? [{ key: `rl:${opts.prefix}:acct:${account}`, label: "account" as const }]
        : []),
    ];

    try {
      for (const bucket of buckets) {
        const result = await hit(bucket.key, opts.limit, opts.windowSec);
        res.setHeader("X-RateLimit-Limit", String(opts.limit));
        res.setHeader("X-RateLimit-Remaining", String(Math.max(0, opts.limit - result.count)));
        if (!result.allowed) {
          res.setHeader("Retry-After", String(result.retryAfterSec));
          return next(
            new AppError(
              429,
              "Too many requests. Please try again shortly.",
              "RATE_LIMITED",
            ),
          );
        }
      }
      return next();
    } catch (err) {
      console.warn("[rate-limit] Redis unavailable — allowing request", err);
      return next();
    }
  };
}

/** Body email helper for login-style routes. */
export function bodyEmailKey(req: Request): string | undefined {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === "string" ? email : undefined;
}

/** Body target helper for OTP / password-reset routes. */
export function bodyTargetKey(req: Request): string | undefined {
  const target = (req.body as { target?: unknown } | undefined)?.target;
  return typeof target === "string" ? target : undefined;
}
