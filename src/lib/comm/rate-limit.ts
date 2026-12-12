interface RateBucket {
  timestamps: number[];
}

const globalRate = globalThis as unknown as {
  commRateBuckets?: Map<string, RateBucket>;
  commRateGcTimer?: NodeJS.Timeout | null;
};

if (!globalRate.commRateBuckets) {
  globalRate.commRateBuckets = new Map<string, RateBucket>();
}

const buckets = globalRate.commRateBuckets;

function ensureRateGcLoop() {
  if (globalRate.commRateGcTimer) return;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets.entries()) {
      b.timestamps = b.timestamps.filter((t) => now - t < 10 * 60_000);
      if (b.timestamps.length === 0) {
        buckets.delete(k);
      }
    }
  }, 60_000);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  globalRate.commRateGcTimer = timer;
}

const MAX_RATE_BUCKETS = 10_000;

export function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}

export function checkCommRateLimit(
  key: string,
  maxHits: number,
  windowMs: number,
  now = Date.now()
): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
  ensureRateGcLoop();
  if (!buckets.has(key) && buckets.size >= MAX_RATE_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) {
      buckets.delete(oldestKey);
    }
  }
  const bucket = buckets.get(key) || { timestamps: [] };
  const cutoff = now - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= maxHits) {
    const oldest = bucket.timestamps[0] || now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    buckets.set(key, bucket);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  bucket.timestamps.push(now);
  buckets.set(key, bucket);
  return {
    allowed: true,
    remaining: Math.max(0, maxHits - bucket.timestamps.length),
    retryAfterSeconds: 0,
  };
}

export function clearCommRateLimitsForTests() {
  buckets.clear();
  if (globalRate.commRateGcTimer) {
    clearInterval(globalRate.commRateGcTimer);
    globalRate.commRateGcTimer = null;
  }
}
