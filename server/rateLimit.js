export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  keyGenerator = (req) => req.ip || req.socket?.remoteAddress || 'unknown',
  message = 'Demasiadas solicitudes. Intenta nuevamente más tarde.',
  skip = null,
} = {}) {
  const buckets = new Map();

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.max(10_000, Math.min(windowMs, 5 * 60_000)));
  if (typeof cleanupInterval.unref === 'function') {
    cleanupInterval.unref();
  }

  function middleware(req, res, next) {
    if (typeof skip === 'function' && skip(req)) {
      return next();
    }
    const key = String(keyGenerator(req) || 'unknown');
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message,
        retryAfterSeconds: retryAfterSec,
      });
    }

    return next();
  }

  middleware.reset = (key) => {
    if (key === undefined) buckets.clear();
    else buckets.delete(String(key));
  };

  middleware.destroy = () => {
    clearInterval(cleanupInterval);
    buckets.clear();
  };

  return middleware;
}
