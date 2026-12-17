/**
 * Server-only Supabase PostgREST + AES-256-GCM encryption helper for Cloud Auto-Fill.
 * Prefixed with _ under api/ so Vercel does not expose this module as an HTTP route.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { sanitizeLogTemplates } from './logQuality.js'

const KEMNAKER_USERS_ME_URL = 'https://monev-api.maganghub.kemnaker.go.id/api/v1/users/me'
const KEMNAKER_REFRESH_URL = 'https://monev-api.maganghub.kemnaker.go.id/api/v1/auth/refresh'
const TABLE_NAME = 'cloud_autofill_subscriptions'
const CIPHER_ALGO = 'aes-256-gcm'

export function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/rest\/v1$/i, '')
  const secretKey = (
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim()
  const encryptionSecret = (
    process.env.CLOUD_ENCRYPTION_KEY ||
    process.env.CRON_SECRET ||
    ''
  ).trim()

  return {
    url,
    secretKey,
    encryptionSecret,
    isConfigured: Boolean(url && secretKey && encryptionSecret)
  }
}

export function buildSupabaseHeaders(secretKey, extra = {}) {
  const headers = {
    apikey: secretKey,
    'Content-Type': 'application/json',
    ...extra
  }
  // Supabase sb_secret_* keys are opaque strings (not JWTs) and must ONLY go in apikey
  if (!secretKey.startsWith('sb_secret_')) {
    headers.Authorization = `Bearer ${secretKey}`
  }
  return headers
}

function deriveEncryptionKey(secret) {
  return createHash('sha256').update(secret, 'utf8').digest()
}

export function encryptToken(plainToken, secret) {
  if (!secret) {
    throw new Error('CLOUD_ENCRYPTION_KEY belum diatur di server.')
  }
  const key = deriveEncryptionKey(secret)
  const iv = randomBytes(12)
  const cipher = createCipheriv(CIPHER_ALGO, key, iv)
  const encrypted = Buffer.concat([cipher.update(plainToken, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`
}

export function decryptToken(payload, secret) {
  if (!secret) {
    throw new Error('CLOUD_ENCRYPTION_KEY belum diatur di server.')
  }
  const parts = String(payload || '').split(':')
  if (parts.length !== 3) {
    throw new Error('Format token terenkripsi tidak valid.')
  }
  const [ivB64, tagB64, dataB64] = parts
  const key = deriveEncryptionKey(secret)
  const decipher = createDecipheriv(CIPHER_ALGO, key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final()
  ])
  return decrypted.toString('utf8')
}

export async function verifyKemnakerToken(accessToken) {
  const cleanToken = String(accessToken || '').replace(/^Bearer\s+/i, '').trim()
  if (!cleanToken) {
    return { ok: false, status: 400, error: 'Token sesi MagangHub tidak boleh kosong.' }
  }

  const res = await fetch(KEMNAKER_USERS_ME_URL, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${cleanToken}`,
      Origin: 'https://monev.maganghub.kemnaker.go.id',
      Referer: 'https://monev.maganghub.kemnaker.go.id/'
    }
  })

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: 401, error: 'Token sesi MagangHub tidak valid atau sudah habis.' }
  }

  if (!res.ok) {
    return { ok: false, status: 502, error: `Server Kemnaker merespons HTTP ${res.status}.` }
  }

  const json = await res.json().catch(() => ({}))
  const user = json.data || json
  const portalUserId = user?.id ? String(user.id).trim() : ''
  const name = user?.name ? String(user.name).trim() : 'Peserta'

  if (!portalUserId) {
    return { ok: false, status: 502, error: 'Gagal membaca ID peserta dari portal Kemnaker.' }
  }

  return { ok: true, portalUserId, name, cleanToken }
}

export function mergeCookieHeader(existingCookieHeader, setCookieHeaders = []) {
  const jar = new Map()
  for (const part of String(existingCookieHeader || '').split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    jar.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim())
  }

  for (const setCookie of setCookieHeaders) {
    const firstPart = String(setCookie || '').split(';')[0]?.trim() || ''
    const eqIdx = firstPart.indexOf('=')
    if (eqIdx <= 0) continue
    const name = firstPart.slice(0, eqIdx).trim()
    const val = firstPart.slice(eqIdx + 1).trim()
    if (name) {
      jar.set(name, val)
    }
  }

  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

export function normalizeRefreshCookieHeader(rawCookie) {
  let clean = String(rawCookie || '').trim()
  if (!clean) return ''
  clean = clean.replace(/^cookie\s*:\s*/i, '').trim()
  if (!clean) return ''
  if (!clean.includes('=')) {
    return `monev_refresh_token=${clean}`
  }
  return clean
}

export async function refreshKemnakerSession(cookieHeader) {
  const cleanCookie = normalizeRefreshCookieHeader(cookieHeader)
  if (!cleanCookie) {
    return { ok: false, status: 401, error: 'Refresh cookie kosong.' }
  }

  const res = await fetch(KEMNAKER_REFRESH_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Cookie: cleanCookie,
      Origin: 'https://monev.maganghub.kemnaker.go.id',
      Referer: 'https://monev.maganghub.kemnaker.go.id/'
    }
  })

  const setCookies =
    typeof res.headers?.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers?.get?.('set-cookie')
        ? [res.headers.get('set-cookie')]
        : []
  const mergedCookieHeader = mergeCookieHeader(cleanCookie, setCookies)

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, error: `Refresh cookie Kemnaker ditolak/habis (HTTP ${res.status}).` }
  }

  if (!res.ok) {
    return { ok: false, status: res.status, error: `Refresh gagal (HTTP ${res.status}).` }
  }

  const json = await res.json().catch(() => ({}))
  const newToken = String(
    json?.access_token || json?.token || json?.data?.access_token || json?.data?.token || ''
  ).trim()
  if (!newToken) {
    return { ok: false, status: 401, error: 'Server Kemnaker tidak mengembalikan access_token baru.' }
  }

  return {
    ok: true,
    status: res.status,
    accessToken: newToken,
    mergedCookieHeader
  }
}

async function supabaseRest(pathWithQuery, options = {}) {
  const cfg = getSupabaseConfig()
  if (!cfg.url || !cfg.secretKey) {
    throw new Error('SUPABASE_URL dan SUPABASE_SECRET_KEY belum diatur.')
  }
  const url = `${cfg.url}/rest/v1/${pathWithQuery}`
  const res = await fetch(url, {
    ...options,
    headers: buildSupabaseHeaders(cfg.secretKey, options.headers)
  })
  return res
}

export async function getCloudSubscription(portalUserId) {
  const res = await supabaseRest(
    `${TABLE_NAME}?portal_user_id=eq.${encodeURIComponent(portalUserId)}&select=portal_user_id,participant_name,encrypted_refresh_cookie,encrypted_gemini_key,telegram_chat_id,work_days,timezone,auto_fill_time,holiday_override_date,log_templates,last_template_index,ai_paraphrase_enabled,enabled,last_status,last_run_date,last_error,updated_at`
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Supabase GET gagal (${res.status}): ${text}`)
  }
  const rows = await res.json().catch(() => [])
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null
}

export async function upsertCloudSubscription(input) {
  const cfg = getSupabaseConfig()
  const encryptedToken = encryptToken(input.accessToken, cfg.encryptionSecret)

  const rawHoliday = String(input.holidayOverrideDate || '').trim()
  const cleanHoliday = /^\d{4}-\d{2}-\d{2}$/.test(rawHoliday) ? rawHoliday : null
  const cleanChatId = input.telegramChatId
    ? String(input.telegramChatId).trim().slice(0, 64)
    : null

  const rawTime = String(input.autoFillTime || '23:00').trim()
  const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(rawTime)
  const cleanAutoFillTime = timeMatch ? `${timeMatch[1]}:${timeMatch[2]}` : '23:00'

  const record = {
    portal_user_id: input.portalUserId,
    participant_name: String(input.name || 'Peserta').slice(0, 120),
    encrypted_token: encryptedToken,
    telegram_chat_id: cleanChatId || null,
    work_days:
      Array.isArray(input.workDays) && input.workDays.length > 0
        ? input.workDays.map(Number).filter((n) => n >= 1 && n <= 7)
        : [1, 2, 3, 4, 5],
    timezone: ['WIB', 'WITA', 'WIT'].includes(input.timezone) ? input.timezone : 'WIB',
    auto_fill_time: cleanAutoFillTime,
    holiday_override_date: cleanHoliday,
    enabled: true,
    last_error: null
  }

  if (typeof input.refreshCookie === 'string' && input.refreshCookie.trim()) {
    const normalizedCookie = normalizeRefreshCookieHeader(input.refreshCookie).slice(0, 4096)
    if (normalizedCookie) {
      record.encrypted_refresh_cookie = encryptToken(normalizedCookie, cfg.encryptionSecret)
    }
  } else if (input.refreshCookie === null) {
    record.encrypted_refresh_cookie = null
  }

  if (Array.isArray(input.logTemplates)) {
    record.log_templates = sanitizeLogTemplates(input.logTemplates)
  }

  if (typeof input.aiParaphraseEnabled === 'boolean') {
    record.ai_paraphrase_enabled = input.aiParaphraseEnabled
  }

  if (typeof input.geminiApiKey === 'string' && input.geminiApiKey.trim()) {
    record.encrypted_gemini_key = encryptToken(
      input.geminiApiKey.trim().slice(0, 512),
      cfg.encryptionSecret
    )
  } else if (input.geminiApiKey === null) {
    record.encrypted_gemini_key = null
  }

  const res = await supabaseRest(`${TABLE_NAME}?on_conflict=portal_user_id`, {
    method: 'POST',
    headers: {
      Prefer: 'resolution=merge-duplicates,return=representation'
    },
    body: JSON.stringify(record)
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Supabase upsert gagal (${res.status}): ${text}`)
  }
  const rows = await res.json().catch(() => [])
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : record
}

export async function deleteCloudSubscription(portalUserId) {
  const res = await supabaseRest(
    `${TABLE_NAME}?portal_user_id=eq.${encodeURIComponent(portalUserId)}`,
    { method: 'DELETE' }
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Supabase delete gagal (${res.status}): ${text}`)
  }
}

export async function listActiveCloudSubscriptions() {
  const res = await supabaseRest(
    `${TABLE_NAME}?enabled=eq.true&select=portal_user_id,participant_name,encrypted_token,encrypted_refresh_cookie,encrypted_gemini_key,telegram_chat_id,work_days,timezone,auto_fill_time,holiday_override_date,log_templates,last_template_index,ai_paraphrase_enabled,last_status,last_run_date`
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Supabase list gagal (${res.status}): ${text}`)
  }
  const rows = await res.json().catch(() => [])
  return Array.isArray(rows) ? rows : []
}

export async function updateCloudSubscriptionRunStatus(portalUserId, patch) {
  const res = await supabaseRest(
    `${TABLE_NAME}?portal_user_id=eq.${encodeURIComponent(portalUserId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch)
    }
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    console.warn(`Gagal update status cloud subscription ${portalUserId}:`, res.status, text)
  }
}
