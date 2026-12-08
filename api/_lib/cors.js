/**
 * Strict same-origin / allowlisted CORS guard for Vercel Serverless Functions.
 * Blocks unauthorized third-party websites from abusing /api/* as an open proxy.
 */

export function resolveAllowedOrigin(req) {
  const origin = String(req.headers?.origin || '').trim()
  if (!origin) return { allowed: true, origin: '' }

  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').trim()
  const sameOriginCandidates = host ? [`https://${host}`, `http://${host}`] : []

  const envAllowed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)

  const normalizedOrigin = origin.replace(/\/+$/, '')

  if (sameOriginCandidates.includes(normalizedOrigin) || envAllowed.includes(normalizedOrigin)) {
    return { allowed: true, origin: normalizedOrigin }
  }

  // Allow local Vite preview during local development only
  if (!process.env.VERCEL && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalizedOrigin)) {
    return { allowed: true, origin: normalizedOrigin }
  }

  return { allowed: false, origin: normalizedOrigin }
}

export function applyCorsHeaders(req, res, allowedMethods = 'GET, POST, OPTIONS') {
  const { allowed, origin } = resolveAllowedOrigin(req)
  res.setHeader('Vary', 'Origin')

  if (!allowed) {
    res.status(403).json({ error: 'Forbidden: Origin tidak diizinkan.' })
    return { ok: false, isPreflight: false }
  }

  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
  res.setHeader('Access-Control-Allow-Methods', allowedMethods)
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept')

  if (req.method === 'OPTIONS') {
    res.status(200).end()
    return { ok: true, isPreflight: true }
  }

  return { ok: true, isPreflight: false }
}
