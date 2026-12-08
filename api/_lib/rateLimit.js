/**
 * Lightweight per-instance sliding-window rate limiter for Vercel Serverless Functions.
 * Protects warm function instances against rapid burst floods.
 */

const buckets = new Map()
const MAX_TRACKED_IPS = 2000

function getClientIp(req) {
  const forwarded = String(req.headers?.['x-forwarded-for'] || '')
    .split(',')[0]
    ?.trim()
  return forwarded || String(req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown')
}

export function applyRateLimit(req, res, options = {}) {
  const limit = options.limit ?? 60
  const windowMs = options.windowMs ?? 60_000
  const scope = options.scope || 'default'

  // Allow unit tests to opt out unless explicitly testing rate limiting
  if (process.env.VITEST && !options.enforceInTest) {
    return true
  }

  const now = Date.now()
  const key = `${scope}:${getClientIp(req)}`

  if (buckets.size > MAX_TRACKED_IPS) {
    for (const [k, entry] of buckets.entries()) {
      if (now >= entry.resetAt) buckets.delete(k)
    }
  }

  const existing = buckets.get(key)
  if (!existing || now >= existing.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs })
    return true
  }

  existing.count += 1
  if (existing.count > limit) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
    res.setHeader('Retry-After', String(retryAfterSec))
    res.status(429).json({
      error: 'Terlalu banyak permintaan. Silakan coba lagi dalam beberapa detik.'
    })
    return false
  }

  return true
}

export function resetRateLimitBuckets() {
  buckets.clear()
}
