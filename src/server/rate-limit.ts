import { isIP } from "node:net";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const limiters = new Map<string, Ratelimit>();
let warnedMissingRedis = false;

interface MemoryBucket {
  timestamps: number[];
}

const memoryBuckets = new Map<string, MemoryBucket>();
const MAX_MEMORY_BUCKETS = 5000;

function getRedisLimiter(scope: string, maxRequests: number, windowMs: number): Ratelimit | null {
  const cacheKey = `${scope}:${maxRequests}:${windowMs}`;
  const existing = limiters.get(cacheKey);
  if (existing) return existing;

  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!url || !token) {
    if (!warnedMissingRedis && process.env.NODE_ENV !== "test") {
      warnedMissingRedis = true;
      console.warn(
        "[BriefReady] UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN missing; using bounded in-memory rate limiter."
      );
    }
    return null;
  }

  const windowSec = Math.max(1, Math.round(windowMs / 1000));
  const instance = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(maxRequests, `${windowSec} s`),
    analytics: false,
    prefix: `briefready:rl:${scope}`,
  });

  limiters.set(cacheKey, instance);
  return instance;
}

function checkMemoryRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; remaining: number; resetMs: number } {
  const now = Date.now();
  const cutoff = now - windowMs;

  if (memoryBuckets.size > MAX_MEMORY_BUCKETS) {
    for (const [k, bucket] of memoryBuckets.entries()) {
      const active = bucket.timestamps.filter((t) => t > cutoff);
      if (active.length === 0) {
        memoryBuckets.delete(k);
      } else {
        bucket.timestamps = active;
      }
      if (memoryBuckets.size <= MAX_MEMORY_BUCKETS * 0.8) break;
    }
  }

  const bucket = memoryBuckets.get(key) ?? { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= maxRequests) {
    const oldest = bucket.timestamps[0] ?? now;
    return {
      allowed: false,
      remaining: 0,
      resetMs: Math.max(0, oldest + windowMs - now),
    };
  }

  bucket.timestamps.push(now);
  memoryBuckets.set(key, bucket);

  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - bucket.timestamps.length),
    resetMs: windowMs,
  };
}

function parseValidIp(candidate: string | null | undefined): string | null {
  if (!candidate) return null;
  const cleaned = candidate.trim().replace(/^\[|\]$/g, "");
  if (!cleaned || cleaned.length > 64) return null;
  return isIP(cleaned) !== 0 ? cleaned : null;
}

/**
 * Extracts client IP preferring trusted platform ingress headers
 * (Vercel, Cloudflare, Fly.io) over client-spoofable forwarding headers.
 */
export function extractClientIp(headers: Headers): string {
  // 1. Trusted platform ingress headers injected at the edge (cannot be forged by clients behind the edge)
  const trustedHeaders = [
    "x-vercel-forwarded-for",
    "cf-connecting-ip",
    "fly-client-ip",
  ];
  for (const name of trustedHeaders) {
    const raw = headers.get(name);
    if (!raw) continue;
    const first = parseValidIp(raw.split(",")[0]);
    if (first) return first;
  }

  // 2. Fallback for reverse proxies: prefer the rightmost proxy-appended entry in x-forwarded-for
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      const valid = parseValidIp(parts[i]);
      if (valid) return valid;
    }
  }

  const realIp = parseValidIp(headers.get("x-real-ip"));
  if (realIp) return realIp;

  return "anonymous";
}

export async function checkEndpointRateLimit(
  headers: Headers,
  scope: string,
  maxRequests = 10,
  windowMs = 60_000,
  options?: { failClosedOnRedisError?: boolean }
): Promise<{
  allowed: boolean;
  remaining: number;
  resetMs: number;
}> {
  if (process.env.NODE_ENV === "test") {
    return { allowed: true, remaining: maxRequests, resetMs: 0 };
  }

  const ip = extractClientIp(headers);
  const instance = getRedisLimiter(scope, maxRequests, windowMs);

  if (!instance) {
    if (process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT === "true") {
      return { allowed: false, remaining: 0, resetMs: windowMs };
    }
    return checkMemoryRateLimit(`${scope}:${ip}`, maxRequests, windowMs);
  }

  try {
    const res = await instance.limit(ip);
    return {
      allowed: res.success,
      remaining: res.remaining,
      resetMs: Math.max(0, res.reset - Date.now()),
    };
  } catch {
    // Fail closed for paid media routes when distributed Redis is configured but unreachable
    if (options?.failClosedOnRedisError) {
      return { allowed: false, remaining: 0, resetMs: windowMs };
    }
    return checkMemoryRateLimit(`${scope}:${ip}`, maxRequests, windowMs);
  }
}

export async function checkFreeTierRateLimit(headers: Headers): Promise<{
  allowed: boolean;
  remaining: number;
  resetMs: number;
}> {
  return checkEndpointRateLimit(headers, "analyze", 10, 60_000);
}
