/**
 * Vercel Serverless Function — Monev Kemnaker API Proxy
 * Forwards allowlisted Monev requests with Origin and Referer headers to bypass CORS.
 */

import { applyCorsHeaders } from './_lib/cors.js'
import { applyRateLimit } from './_lib/rateLimit.js'

const KEMNAKER_API_ORIGIN = 'https://monev-api.maganghub.kemnaker.go.id'
const KEMNAKER_API_BASE = `${KEMNAKER_API_ORIGIN}/api/v1`

const ALLOWED_PATH_PATTERNS = [
  /^users\/me(\/home)?$/,
  /^attendances(\/with-daily-log)?$/,
  /^daily-logs$/,
  /^holidays$/
]

const PUBLIC_KEMNAKER_PATHS = new Set(['holidays'])
const PROXY_TIMEOUT_MS = 15_000

function isAllowedKemnakerPath(cleanPath) {
  return ALLOWED_PATH_PATTERNS.some((pattern) => pattern.test(cleanPath))
}

export default async function handler(req, res) {
  const cors = applyCorsHeaders(req, res, 'GET, POST, OPTIONS')
  if (!cors.ok || cors.isPreflight) return
  if (!applyRateLimit(req, res, { scope: 'monev-proxy', limit: 120, windowMs: 60_000 })) return

  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const rawPath = req.query.path || ''
    const joinedPath = Array.isArray(rawPath) ? rawPath.join('/') : String(rawPath)
    const cleanPath = joinedPath.replace(/^\/+/, '').replace(/\/+$/, '')

    if (!cleanPath || cleanPath.includes('..')) {
      return res.status(400).json({ error: 'Invalid API endpoint path' })
    }

    if (!isAllowedKemnakerPath(cleanPath)) {
      return res.status(403).json({ error: 'Endpoint tidak diizinkan melalui proxy ini.' })
    }

    const authHeader = String(req.headers.authorization || '').trim()
    if (!PUBLIC_KEMNAKER_PATHS.has(cleanPath) && !authHeader) {
      return res.status(401).json({ error: 'Unauthorized: Authorization header wajib disertakan.' })
    }

    const targetUrl = new URL(`${KEMNAKER_API_BASE}/${cleanPath}`)
    if (targetUrl.origin !== KEMNAKER_API_ORIGIN) {
      return res.status(400).json({ error: 'Disallowed target origin' })
    }

    for (const [key, val] of Object.entries(req.query)) {
      if (key === 'path' || val === undefined) continue
      if (Array.isArray(val)) {
        for (const item of val) {
          targetUrl.searchParams.append(key, String(item))
        }
      } else {
        targetUrl.searchParams.set(key, String(val))
      }
    }

    const headers = {
      Accept: req.headers.accept || 'application/json',
      Origin: 'https://monev.maganghub.kemnaker.go.id',
      Referer: 'https://monev.maganghub.kemnaker.go.id/'
    }

    if (req.headers.authorization) {
      headers['Authorization'] = req.headers.authorization
    }
    if (req.headers['content-type']) {
      headers['Content-Type'] = req.headers['content-type']
    }

    const fetchOptions = {
      method: req.method,
      headers,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS)
    }

    if (req.method === 'POST' && req.body !== undefined && req.body !== null) {
      fetchOptions.body =
        typeof req.body === 'string' || Buffer.isBuffer(req.body)
          ? req.body
          : JSON.stringify(req.body)
    }

    const kemnakerRes = await fetch(targetUrl.toString(), fetchOptions)

    if (kemnakerRes.status === 204 || kemnakerRes.status === 304) {
      return res.status(kemnakerRes.status).end()
    }

    const contentType = kemnakerRes.headers.get('content-type') || 'application/json'
    res.status(kemnakerRes.status)
    res.setHeader('Content-Type', contentType)

    if (contentType.includes('application/json')) {
      const data = await kemnakerRes.json().catch(() => ({}))
      return res.json(data)
    }

    const text = await kemnakerRes.text()
    return res.send(text)
  } catch (err) {
    console.error('[monev-proxy error]:', err)
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    return res.status(isTimeout ? 504 : 502).json({
      error: isTimeout
        ? 'Gateway Timeout: Server Kemnaker tidak merespons tepat waktu.'
        : 'Proxy Error: Gagal menghubungi server Kemnaker.'
    })
  }
}
