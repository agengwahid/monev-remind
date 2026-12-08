/**
 * Vercel Serverless Function — Manajemen Langganan Auto-Isi Cloud 23:00 WIB (Supabase)
 * Seluruh akses ke Supabase menggunakan server-side Secret Key & enkripsi AES-256-GCM.
 * Identitas pengguna selalu diverifikasi langsung ke API resmi Kemnaker (/users/me).
 */

import { applyCorsHeaders } from './_lib/cors.js'
import { applyRateLimit } from './_lib/rateLimit.js'
import {
  deleteCloudSubscription,
  getCloudSubscription,
  getSupabaseConfig,
  upsertCloudSubscription,
  verifyKemnakerToken
} from './_lib/supabaseCloud.js'

function parseJsonBody(req) {
  if (!req.body) return {}
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body)
    } catch {
      return {}
    }
  }
  return typeof req.body === 'object' ? req.body : {}
}

function extractToken(req, body) {
  if (body?.accessToken) return String(body.accessToken)
  const authHeader = req.headers?.authorization || ''
  return authHeader.replace(/^Bearer\s+/i, '').trim()
}

export default async function handler(req, res) {
  const cors = applyCorsHeaders(req, res, 'GET, POST, OPTIONS')
  if (!cors.ok || cors.isPreflight) return
  if (!applyRateLimit(req, res, { scope: 'cloud-autofill', limit: 30, windowMs: 60_000 })) return

  const cfg = getSupabaseConfig()

  if (req.method === 'GET') {
    if (!cfg.isConfigured) {
      return res.status(200).json({ configured: false, enabled: false })
    }

    const token = extractToken(req, {})
    if (!token) {
      return res.status(200).json({ configured: true })
    }

    try {
      const verified = await verifyKemnakerToken(token)
      if (!verified.ok) {
        return res.status(verified.status).json({ configured: true, error: verified.error })
      }
      const sub = await getCloudSubscription(verified.portalUserId)
      return res.status(200).json({
        configured: true,
        enabled: Boolean(sub?.enabled),
        hasRefreshCookie: Boolean(sub?.encrypted_refresh_cookie),
        autoFillTime: sub?.auto_fill_time || '23:00',
        lastStatus: sub?.last_status || '',
        lastRunDate: sub?.last_run_date || '',
        lastError: sub?.last_error || '',
        updatedAt: sub?.updated_at || ''
      })
    } catch (err) {
      return res.status(502).json({
        configured: true,
        error: err instanceof Error ? err.message : 'Gagal memeriksa status Cloud Auto-Fill.'
      })
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  if (!cfg.isConfigured) {
    return res.status(503).json({
      configured: false,
      error:
        'Cloud Auto-Fill belum dikonfigurasi di server (SUPABASE_URL, SUPABASE_SECRET_KEY, CLOUD_ENCRYPTION_KEY).'
    })
  }

  const body = parseJsonBody(req)
  const action = String(body.action || '').trim().toLowerCase()
  if (!['enable', 'disable', 'sync', 'status'].includes(action)) {
    return res.status(400).json({ error: 'Action tidak valid.' })
  }

  const token = extractToken(req, body)
  try {
    const verified = await verifyKemnakerToken(token)
    if (!verified.ok) {
      return res.status(verified.status).json({ configured: true, error: verified.error })
    }

    if (action === 'status') {
      const sub = await getCloudSubscription(verified.portalUserId)
      return res.status(200).json({
        configured: true,
        enabled: Boolean(sub?.enabled),
        hasRefreshCookie: Boolean(sub?.encrypted_refresh_cookie),
        autoFillTime: sub?.auto_fill_time || '23:00',
        lastStatus: sub?.last_status || '',
        lastRunDate: sub?.last_run_date || '',
        lastError: sub?.last_error || '',
        updatedAt: sub?.updated_at || ''
      })
    }

    if (action === 'disable') {
      await deleteCloudSubscription(verified.portalUserId)
      return res.status(200).json({
        configured: true,
        enabled: false,
        hasRefreshCookie: false,
        message: 'Auto-Isi Cloud 23:00 WIB dinonaktifkan & seluruh sesi Anda dihapus dari server.'
      })
    }

    if (action === 'enable' && body.consentAccepted !== true) {
      return res.status(400).json({
        configured: true,
        error: 'Persetujuan opt-in wajib dicentang sebelum mengaktifkan Auto-Isi Cloud.'
      })
    }

    if (action === 'sync') {
      const existing = await getCloudSubscription(verified.portalUserId)
      if (!existing || !existing.enabled) {
        return res.status(200).json({ configured: true, enabled: false, hasRefreshCookie: false })
      }
    }

    const row = await upsertCloudSubscription({
      portalUserId: verified.portalUserId,
      name: verified.name,
      accessToken: verified.cleanToken,
      refreshCookie:
        body.refreshCookie === null
          ? null
          : typeof body.refreshCookie === 'string' && body.refreshCookie.trim()
            ? body.refreshCookie.trim()
            : undefined,
      telegramChatId: body.telegramChatId,
      workDays: body.workDays,
      timezone: body.timezone,
      autoFillTime: body.autoFillTime,
      holidayOverrideDate: body.holidayOverrideDate
    })

    const hasRefreshCookie = Boolean(row.encrypted_refresh_cookie)
    const savedTime = row.auto_fill_time || '23:00'
    const savedTz = row.timezone || 'WIB'
    return res.status(200).json({
      configured: true,
      enabled: true,
      hasRefreshCookie,
      autoFillTime: savedTime,
      lastStatus: row.last_status || '',
      lastRunDate: row.last_run_date || '',
      lastError: row.last_error || '',
      updatedAt: row.updated_at || '',
      message: hasRefreshCookie
        ? `Auto-Isi Cloud ${savedTime} ${savedTz} & Perpanjangan Sesi Otomatis aktif!`
        : `Auto-Isi Cloud ${savedTime} ${savedTz} aktif! Server akan mengisi Monev otomatis jika masih kosong.`
    })
  } catch (err) {
    return res.status(502).json({
      configured: true,
      error: err instanceof Error ? err.message : 'Gagal memproses permintaan Cloud Auto-Fill.'
    })
  }
}
