/**
 * Vercel Serverless Function — Monev Kemnaker API Proxy
 * Forwards requests to Kemnaker with Origin and Referer headers to bypass CORS.
 */

const KEMNAKER_API_ORIGIN = 'https://monev-api.maganghub.kemnaker.go.id'
const KEMNAKER_API_BASE = `${KEMNAKER_API_ORIGIN}/api/v1`

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept')

  if (req.method === 'OPTIONS') {
    return res.status(200).end()
  }

  try {
    const rawPath = req.query.path || ''
    const joinedPath = Array.isArray(rawPath) ? rawPath.join('/') : String(rawPath)
    const cleanPath = joinedPath.replace(/^\/+/, '')

    if (!cleanPath || cleanPath.includes('..')) {
      return res.status(400).json({ error: 'Invalid API endpoint path' })
    }

    const targetUrl = new URL(`${KEMNAKER_API_BASE}/${cleanPath}`)
    if (targetUrl.origin !== KEMNAKER_API_ORIGIN) {
      return res.status(400).json({ error: 'Disallowed target origin' })
    }

    // Forward query params (excluding the rewrite param 'path')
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
      headers
    }

    if (!['GET', 'HEAD'].includes(req.method) && req.body !== undefined && req.body !== null) {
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
    return res.status(502).json({
      error: 'Proxy Error',
      message: err instanceof Error ? err.message : String(err)
    })
  }
}
