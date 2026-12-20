import { isIP } from "node:net";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const limiters = new Map<string, Ratelimit>();
let warnedMissingRedis = false;
let warnedUntrustedIp = false;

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

export interface ClientIpTrustConfig {
  vercel?: boolean;
  cloudflare?: boolean;
  fly?: boolean;
  trustProxy?: boolean;
  trustedHeader?: string | null;
}

function getRuntimeTrustConfig(): ClientIpTrustConfig {
  return {
    vercel: process.env.VERCEL === "1",
    cloudflare: process.env.CF_PAGES === "1" || process.env.TRUST_CLOUDFLARE === "true",
    fly: Boolean(process.env.FLY_APP_NAME),
    trustProxy: process.env.TRUST_PROXY === "true" || process.env.VERCEL === "1",
    trustedHeader: process.env.TRUSTED_PROXY_HEADER?.trim().toLowerCase() || null,
  };
}

/**
 * Resolves a verified client IP ONLY from headers guaranteed to be overwritten
 * by the active deployment ingress or explicitly configured trusted proxy.
 * Returns null when no trusted client IP is available so unrelated visitors
 * are never collapsed into one shared "anonymous" quota.
 */
export function resolveTrustedClientIp(
  headers: Headers,
  config: ClientIpTrustConfig = getRuntimeTrustConfig()
): string | null {
  // 1. Explicitly configured single trusted header (e.g. Nginx x-real-ip)
  if (config.trustedHeader) {
    const raw = headers.get(config.trustedHeader);
    if (raw) {
      const candidate = parseValidIp(raw.split(",")[0]);
      if (candidate) return candidate;
    }
  }

  // 2. Platform-verified ingress headers (only trusted when actually running on that platform)
  if (config.vercel) {
    const raw = headers.get("x-vercel-forwarded-for");
    if (raw) {
      const first = parseValidIp(raw.split(",")[0]);
      if (first) return first;
    }
  }
  if (config.cloudflare) {
    const cf = parseValidIp(headers.get("cf-connecting-ip"));
    if (cf) return cf;
  }
  if (config.fly) {
    const fly = parseValidIp(headers.get("fly-client-ip"));
    if (fly) return fly;
  }

  // 3. Trusted reverse proxy fallback: use rightmost proxy-appended x-forwarded-for entry
  if (config.trustProxy) {
    const forwarded = headers.get("x-forwarded-for");
    if (forwarded) {
      const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i--) {
        const valid = parseValidIp(parts[i]);
        if (valid) return valid;
      }
    }
  }

  return null;
}

export function extractClientIp(
  headers: Headers,
  config: ClientIpTrustConfig = getRuntimeTrustConfig()
): string {
  return resolveTrustedClientIp(headers, config) ?? "anonymous";
}

export async function checkEndpointRateLimit(
  headers: Headers,
  scope: string,
  maxRequests = 10,
  windowMs = 60_000,
  options?: {
    failClosedOnRedisError?: boolean;
    trustConfig?: ClientIpTrustConfig;
    isProduction?: boolean;
    allowUntrustedLocalDev?: boolean;
  }
): Promise<{
  allowed: boolean;
  remaining: number;
  resetMs: number;
}> {
  if (process.env.NODE_ENV === "test" && !options?.trustConfig) {
    return { allowed: true, remaining: maxRequests, resetMs: 0 };
  }

  const isProd = options?.isProduction ?? process.env.NODE_ENV === "production";
  const ip = resolveTrustedClientIp(headers, options?.trustConfig);
  if (!ip) {
    // Only allow the local-development in-memory fallback when explicitly
    // configured by environment (never inferred from caller-controlled headers).
    const allowLocalDev =
      !isProd &&
      process.env.REQUIRE_TRUSTED_CLIENT_IP !== "true" &&
      (options?.allowUntrustedLocalDev ??
        process.env.BRIEFREADY_LOCAL_DEV === "true");

    if (allowLocalDev) {
      return checkMemoryRateLimit(`${scope}:local-dev`, maxRequests, windowMs);
    }

    if (!warnedUntrustedIp && process.env.NODE_ENV !== "test") {
      warnedUntrustedIp = true;
      console.error(
        "[BriefReady] Rejecting rate-limited request: no trusted ingress IP configured. Deploy behind Vercel/Cloudflare/Fly, set TRUST_PROXY=true / TRUSTED_PROXY_HEADER, or set BRIEFREADY_LOCAL_DEV=true for local development."
      );
    }
    return { allowed: false, remaining: 0, resetMs: windowMs };
  }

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
