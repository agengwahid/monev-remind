import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  paraphraseMonevDraft,
  sanitizeLogTemplates,
  selectRotatedTemplate
} from '../api/_lib/logQuality.js'
import { applyRateLimit, resetRateLimitBuckets } from '../api/_lib/rateLimit.js'
import {
  buildSupabaseHeaders,
  decryptToken,
  encryptToken,
  getSupabaseConfig,
  normalizeRefreshCookieHeader
} from '../api/_lib/supabaseCloud.js'
import cloudHandler from '../api/cloud-autofill.js'
import cronHandler from '../api/cron-monev.js'
import proxyHandler from '../api/monev-proxy.js'

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    setHeader(key, value) {
      this.headers[key] = value
    },
    json(payload) {
      this.body = payload
      return this
    },
    send(payload) {
      this.body = payload
      return this
    },
    end() {
      return this
    }
  }
}

describe('Supabase Cloud Auto-Fill security and API flows', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SUPABASE_URL: 'https://demo-project.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_secret_test_key_123',
      CLOUD_ENCRYPTION_KEY: 'super_secret_32_byte_encryption_key_for_tests',
      CRON_SECRET: 'cron_secret_test'
    }
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('encrypts and decrypts user tokens with AES-256-GCM and rejects tampering', () => {
    const secret = process.env.CLOUD_ENCRYPTION_KEY
    const rawToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sample-payload.sig'
    const cipher = encryptToken(rawToken, secret)

    expect(cipher.split(':')).toHaveLength(3)
    expect(cipher).not.toContain(rawToken)
    expect(decryptToken(cipher, secret)).toBe(rawToken)

    const tampered = cipher.slice(0, -4) + 'AAAA'
    expect(() => decryptToken(tampered, secret)).toThrow()
    expect(() => decryptToken(cipher, 'wrong_secret_key')).toThrow()
  })

  it('uses apikey-only header for sb_secret_ keys and Bearer for legacy JWT keys', () => {
    const newStyle = buildSupabaseHeaders('sb_secret_abc123')
    expect(newStyle.apikey).toBe('sb_secret_abc123')
    expect(newStyle.Authorization).toBeUndefined()

    const legacyStyle = buildSupabaseHeaders('eyJhbGciOiJIUzI1NiJ9.legacy')
    expect(legacyStyle.apikey).toBe('eyJhbGciOiJIUzI1NiJ9.legacy')
    expect(legacyStyle.Authorization).toBe('Bearer eyJhbGciOiJIUzI1NiJ9.legacy')

    process.env.SUPABASE_URL = 'https://demo-project.supabase.co/rest/v1/'
    expect(getSupabaseConfig().url).toBe('https://demo-project.supabase.co')
  })

  it('reports configured=false on GET /api/cloud-autofill when Supabase env is missing', async () => {
    delete process.env.SUPABASE_URL
    const res = createMockRes()
    await cloudHandler({ method: 'GET', headers: {} }, res)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ configured: false, enabled: false })
  })

  it('verifies Kemnaker token and upserts encrypted subscription on enable, then deletes on disable', async () => {
    const requests = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        requests.push({ url: String(url), method: init.method || 'GET', body: init.body })
        if (String(url).endsWith('/users/me')) {
          return new Response(
            JSON.stringify({ data: { id: 'usr-99', name: 'Budi Santoso' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (String(url).includes('/rest/v1/cloud_autofill_subscriptions')) {
          if (init.method === 'POST') {
            const parsed = JSON.parse(String(init.body))
            return new Response(JSON.stringify([{ ...parsed, updated_at: '2026-12-05T10:00:00Z' }]), {
              status: 201,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          if (init.method === 'DELETE') {
            return new Response(null, { status: 204 })
          }
        }
        return new Response('{}', { status: 404 })
      })
    )

    // Enable without consent should be rejected
    const noConsentRes = createMockRes()
    await cloudHandler(
      {
        method: 'POST',
        headers: {},
        body: {
          action: 'enable',
          accessToken: 'kemnaker_tok_abc'
        }
      },
      noConsentRes
    )
    expect(noConsentRes.statusCode).toBe(400)

    // Enable with consent + optional refreshCookie
    const enableRes = createMockRes()
    await cloudHandler(
      {
        method: 'POST',
        headers: {},
        body: {
          action: 'enable',
          consentAccepted: true,
          accessToken: 'kemnaker_tok_abc',
          refreshCookie: 'refresh_token=cookie_secret_v1',
          telegramChatId: '112233',
          workDays: [1, 2, 3, 4, 5],
          timezone: 'WIB',
          autoFillTime: '17:00'
        }
      },
      enableRes
    )

    expect(enableRes.statusCode).toBe(200)
    expect(enableRes.body.enabled).toBe(true)
    expect(enableRes.body.hasRefreshCookie).toBe(true)
    expect(enableRes.body.autoFillTime).toBe('17:00')

    const upsertCall = requests.find((r) => r.method === 'POST')
    expect(upsertCall).toBeTruthy()
    const stored = JSON.parse(upsertCall.body)
    expect(stored.portal_user_id).toBe('usr-99')
    expect(stored.participant_name).toBe('Budi Santoso')
    expect(stored.auto_fill_time).toBe('17:00')
    expect(stored.encrypted_token).not.toContain('kemnaker_tok_abc')
    expect(stored.encrypted_refresh_cookie).not.toContain('cookie_secret_v1')
    expect(decryptToken(stored.encrypted_token, process.env.CLOUD_ENCRYPTION_KEY)).toBe(
      'kemnaker_tok_abc'
    )
    expect(decryptToken(stored.encrypted_refresh_cookie, process.env.CLOUD_ENCRYPTION_KEY)).toBe(
      'refresh_token=cookie_secret_v1'
    )

    // Disable
    const disableRes = createMockRes()
    await cloudHandler(
      {
        method: 'POST',
        headers: {},
        body: { action: 'disable', accessToken: 'kemnaker_tok_abc' }
      },
      disableRes
    )
    expect(disableRes.statusCode).toBe(200)
    expect(disableRes.body.enabled).toBe(false)
    expect(requests.some((r) => r.method === 'DELETE')).toBe(true)
  })

  it('rejects expired Kemnaker token with HTTP 401 and does not touch Supabase', async () => {
    const supabaseCalls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        if (String(url).includes('supabase.co')) {
          supabaseCalls.push(url)
        }
        return new Response('{}', { status: 401 })
      })
    )

    const res = createMockRes()
    await cloudHandler(
      {
        method: 'POST',
        headers: {},
        body: { action: 'enable', accessToken: 'expired_token' }
      },
      res
    )
    expect(res.statusCode).toBe(401)
    expect(supabaseCalls).toHaveLength(0)
  })

  it('processes active Supabase subscriptions in cron-monev and disables expired sessions', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T16:05:00Z')) // 23:05 WIB
    const validEncrypted = encryptToken('valid_user_token', process.env.CLOUD_ENCRYPTION_KEY)
    const expiredEncrypted = encryptToken('expired_user_token', process.env.CLOUD_ENCRYPTION_KEY)
    const patchCalls = []
    const postedAuths = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                portal_user_id: 'u1',
                participant_name: 'Peserta Aktif',
                encrypted_token: validEncrypted,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                holiday_override_date: null
              },
              {
                portal_user_id: 'u2',
                participant_name: 'Peserta Expired',
                encrypted_token: expiredEncrypted,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                holiday_override_date: null
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }

        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && init.method === 'PATCH') {
          patchCalls.push({ url: u, body: JSON.parse(String(init.body)) })
          return new Response(null, { status: 204 })
        }

        const auth = init.headers?.Authorization || ''
        if (u.endsWith('/users/me/home')) {
          if (auth === 'Bearer expired_user_token') {
            return new Response('{}', { status: 401 })
          }
          return new Response(
            JSON.stringify({ data: { has_attendance: false, is_holiday: false } }),
            { status: 200 }
          )
        }
        if (u.endsWith('/users/me')) {
          return new Response(JSON.stringify({ data: { id: 'u1' } }), { status: 200 })
        }
        if (u.includes('/daily-logs')) {
          return new Response(
            JSON.stringify({ data: [{ date: '2026-12-04', activity_log: 'Aktivitas harian' }] }),
            { status: 200 }
          )
        }
        if (u.endsWith('/attendances/with-daily-log')) {
          postedAuths.push(auth)
          return new Response(JSON.stringify({ ok: true }), { status: 201 })
        }
        return new Response('{}', { status: 404 })
      })
    )

    const res = createMockRes()
    await cronHandler({ headers: { authorization: 'Bearer cron_secret_test' } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.totalAccounts).toBe(2)
    expect(postedAuths).toEqual(['Bearer valid_user_token'])

    const u1Patch = patchCalls.find((p) => p.url.includes('u1'))
    const u2Patch = patchCalls.find((p) => p.url.includes('u2'))
    expect(u1Patch.body.last_status).toBe('submitted')
    expect(u1Patch.body.last_error).toBeNull()
    expect(u1Patch.body.enabled).toBeUndefined()
    expect(u2Patch.body.last_status).toBe('session_expired')
    expect(u2Patch.body.last_error).toContain('Sesi MagangHub habis')
    expect(u2Patch.body.enabled).toBe(false)
  })

  it('clears last_error for off_day/already_filled and requires CRON_SECRET on Vercel', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T16:05:00Z')) // 23:05 WIB
    process.env.VERCEL = '1'
    delete process.env.CRON_SECRET

    const unauthRes = createMockRes()
    await cronHandler({ headers: {} }, unauthRes)
    expect(unauthRes.statusCode).toBe(401)

    process.env.CRON_SECRET = 'cron_secret_test'
    const validEncrypted = encryptToken('tok_offday', process.env.CLOUD_ENCRYPTION_KEY)
    const patchCalls = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                portal_user_id: 'u_off',
                participant_name: 'Peserta Libur',
                encrypted_token: validEncrypted,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                holiday_override_date: null
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && init.method === 'PATCH') {
          patchCalls.push(JSON.parse(String(init.body)))
          return new Response(null, { status: 204 })
        }
        if (u.endsWith('/users/me/home')) {
          return new Response(
            JSON.stringify({ data: { has_attendance: false, is_holiday: true } }),
            { status: 200 }
          )
        }
        return new Response('{}', { status: 404 })
      })
    )

    const res = createMockRes()
    await cronHandler({ headers: { authorization: 'Bearer cron_secret_test' } }, res)
    expect(res.statusCode).toBe(200)
    expect(patchCalls[0].last_status).toBe('off_day')
    expect(patchCalls[0].last_error).toBeNull()
  })

  it('blocks unauthorized cross-origin requests and disallowed proxy endpoints/methods', async () => {
    const evilCloudRes = createMockRes()
    await cloudHandler(
      {
        method: 'GET',
        headers: {
          host: 'monev-remind-we84.vercel.app',
          origin: 'https://evil-site.example'
        }
      },
      evilCloudRes
    )
    expect(evilCloudRes.statusCode).toBe(403)
    expect(evilCloudRes.headers['Access-Control-Allow-Origin']).toBeUndefined()

    const sameOriginRes = createMockRes()
    await cloudHandler(
      {
        method: 'GET',
        headers: {
          host: 'monev-remind-we84.vercel.app',
          origin: 'https://monev-remind-we84.vercel.app'
        }
      },
      sameOriginRes
    )
    expect(sameOriginRes.statusCode).toBe(200)
    expect(sameOriginRes.headers['Access-Control-Allow-Origin']).toBe(
      'https://monev-remind-we84.vercel.app'
    )

    const blockedPathRes = createMockRes()
    await proxyHandler(
      {
        method: 'GET',
        query: { path: 'admin/users' },
        headers: { host: 'monev-remind-we84.vercel.app' }
      },
      blockedPathRes
    )
    expect(blockedPathRes.statusCode).toBe(403)

    const blockedMethodRes = createMockRes()
    await proxyHandler(
      {
        method: 'DELETE',
        query: { path: 'attendances' },
        headers: { host: 'monev-remind-we84.vercel.app' }
      },
      blockedMethodRes
    )
    expect(blockedMethodRes.statusCode).toBe(405)
  })

  it('auto-refreshes expired 6h access token using encrypted refresh cookie during cron run', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T16:05:00Z')) // 23:05 WIB
    const oldTokenEnc = encryptToken('expired_6h_token', process.env.CLOUD_ENCRYPTION_KEY)
    const oldCookieEnc = encryptToken('refresh_token=rc_old', process.env.CLOUD_ENCRYPTION_KEY)
    const patchCalls = []
    let postedAuth = ''

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                portal_user_id: 'u_ref',
                participant_name: 'Peserta Refresh',
                encrypted_token: oldTokenEnc,
                encrypted_refresh_cookie: oldCookieEnc,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                holiday_override_date: null
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }

        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && init.method === 'PATCH') {
          patchCalls.push(JSON.parse(String(init.body)))
          return new Response(null, { status: 204 })
        }

        if (u.endsWith('/auth/refresh')) {
          expect(init.headers?.Cookie).toBe('refresh_token=rc_old')
          const headers = new Headers({ 'Content-Type': 'application/json' })
          headers.append('set-cookie', 'refresh_token=rc_new_rotated; Path=/; HttpOnly')
          return new Response(JSON.stringify({ data: { access_token: 'fresh_6h_token' } }), {
            status: 200,
            headers
          })
        }

        const auth = init.headers?.Authorization || ''
        if (u.endsWith('/users/me/home')) {
          if (auth === 'Bearer expired_6h_token') {
            return new Response('{}', { status: 401 })
          }
          return new Response(
            JSON.stringify({ data: { has_attendance: false, is_holiday: false } }),
            { status: 200 }
          )
        }
        if (u.endsWith('/users/me')) {
          return new Response(JSON.stringify({ data: { id: 'u_ref' } }), { status: 200 })
        }
        if (u.includes('/daily-logs')) {
          return new Response(
            JSON.stringify({ data: [{ date: '2026-12-07', activity_log: 'Kerja kemarin' }] }),
            { status: 200 }
          )
        }
        if (u.endsWith('/attendances/with-daily-log')) {
          postedAuth = auth
          return new Response(JSON.stringify({ ok: true }), { status: 201 })
        }
        return new Response('{}', { status: 404 })
      })
    )

    const res = createMockRes()
    await cronHandler({ headers: { authorization: 'Bearer cron_secret_test' } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.results[0].status).toBe('submitted')
    expect(res.body.results[0].refreshedToken).toBeUndefined()
    expect(res.body.results[0].refreshedCookie).toBeUndefined()
    expect(postedAuth).toBe('Bearer fresh_6h_token')

    expect(patchCalls).toHaveLength(1)
    expect(patchCalls[0].last_status).toBe('submitted')
    expect(patchCalls[0].last_error).toBeNull()
    expect(decryptToken(patchCalls[0].encrypted_token, process.env.CLOUD_ENCRYPTION_KEY)).toBe(
      'fresh_6h_token'
    )
    expect(
      decryptToken(patchCalls[0].encrypted_refresh_cookie, process.env.CLOUD_ENCRYPTION_KEY)
    ).toBe('refresh_token=rc_new_rotated')
  })

  it('respects per-user auto_fill_time and skips users whose scheduled time has not arrived', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T10:05:00Z')) // 17:05 WIB

    const tok17 = encryptToken('tok_1700', process.env.CLOUD_ENCRYPTION_KEY)
    const tok23 = encryptToken('tok_2300', process.env.CLOUD_ENCRYPTION_KEY)
    const calledTokens = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                portal_user_id: 'u_17',
                participant_name: 'User 17:00',
                encrypted_token: tok17,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                auto_fill_time: '17:00',
                holiday_override_date: null
              },
              {
                portal_user_id: 'u_23',
                participant_name: 'User 23:00',
                encrypted_token: tok23,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                auto_fill_time: '23:00',
                holiday_override_date: null
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && init.method === 'PATCH') {
          return new Response(null, { status: 204 })
        }
        if (u.endsWith('/users/me/home')) {
          calledTokens.push(init.headers?.Authorization)
          return new Response(
            JSON.stringify({ data: { has_attendance: true, is_holiday: false } }),
            { status: 200 }
          )
        }
        return new Response('{}', { status: 404 })
      })
    )

    const res = createMockRes()
    await cronHandler({ headers: { authorization: 'Bearer cron_secret_test' } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.skippedNotDue).toBe(1)
    expect(res.body.totalAccounts).toBe(1)
    expect(res.body.results[0].name).toBe('User 17:00')
    expect(calledTokens).toEqual(['Bearer tok_1700'])
  })

  it('enforces sliding-window rate limit and returns HTTP 429 with Retry-After', () => {
    resetRateLimitBuckets()
    const req = { headers: { 'x-forwarded-for': '203.0.113.10' } }

    const r1 = createMockRes()
    const r2 = createMockRes()
    const r3 = createMockRes()

    expect(applyRateLimit(req, r1, { scope: 'test', limit: 2, windowMs: 60_000, enforceInTest: true })).toBe(true)
    expect(applyRateLimit(req, r2, { scope: 'test', limit: 2, windowMs: 60_000, enforceInTest: true })).toBe(true)
    expect(applyRateLimit(req, r3, { scope: 'test', limit: 2, windowMs: 60_000, enforceInTest: true })).toBe(false)
    expect(r3.statusCode).toBe(429)
    expect(Number(r3.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
  })

  it('normalizes raw refresh token value and strips Cookie: header prefix', () => {
    expect(normalizeRefreshCookieHeader('raw_refresh_val')).toBe('monev_refresh_token=raw_refresh_val')
    expect(normalizeRefreshCookieHeader('Cookie: monev_refresh_token=abc; acw_tc=xyz')).toBe(
      'monev_refresh_token=abc; acw_tc=xyz'
    )
    expect(normalizeRefreshCookieHeader('monev_refresh_token=abc')).toBe('monev_refresh_token=abc')
    expect(normalizeRefreshCookieHeader('   ')).toBe('')
  })

  it('rotates Bank Templates round-robin and caps at 10 sanitized entries', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `t-${i + 1}`,
      activity_log: `Aktivitas template nomor ${i + 1}`,
      lesson_learned: `Pembelajaran ${i + 1}`,
      obstacles: `Kendala ${i + 1}`
    }))
    const sanitized = sanitizeLogTemplates(many)
    expect(sanitized).toHaveLength(10)

    const two = sanitized.slice(0, 2)
    const first = selectRotatedTemplate(two, -1)
    expect(first.nextIndex).toBe(0)
    expect(first.template.id).toBe('t-1')

    const second = selectRotatedTemplate(two, first.nextIndex)
    expect(second.nextIndex).toBe(1)
    expect(second.template.id).toBe('t-2')

    const wrapped = selectRotatedTemplate(two, second.nextIndex)
    expect(wrapped.nextIndex).toBe(0)
    expect(wrapped.template.id).toBe('t-1')

    expect(selectRotatedTemplate([], -1)).toBeNull()
  })

  it('paraphrases draft via Gemini API and safely falls back to original on error', async () => {
    const original = {
      activity_log: 'Mengerjakan integrasi API dashboard magang dan pengujian komponen bersama tim.',
      lesson_learned: 'Memahami alur autentikasi serta struktur endpoint REST API Kemnaker.',
      obstacles: 'Tidak ada kendala berarti dalam pekerjaan harian bersama mentor.'
    }

    let sentApiKeyHeader = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        if (String(url).includes('generativelanguage.googleapis.com')) {
          sentApiKeyHeader = init.headers?.['x-goog-api-key'] || ''
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          activity_log:
                            'Menyelesaikan pengembangan integrasi API pada halaman dashboard magang sekaligus menjalankan uji fungsional komponen bersama tim.',
                          lesson_learned:
                            'Memperdalam pemahaman mengenai mekanisme autentikasi serta pengelolaan struktur endpoint REST API secara terstruktur.',
                          obstacles:
                            'Seluruh pekerjaan berjalan lancar tanpa kendala signifikan berkat koordinasi rutin bersama mentor dan rekan tim.'
                        })
                      }
                    ]
                  }
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response('{}', { status: 404 })
      })
    )

    const okRes = await paraphraseMonevDraft(original, 'AIzaSyTestKey123')
    expect(okRes.ok).toBe(true)
    expect(okRes.paraphrased).toBe(true)
    expect(sentApiKeyHeader).toBe('AIzaSyTestKey123')
    expect(okRes.draft.activity_log).toContain('Menyelesaikan pengembangan integrasi API')

    // Simulate Gemini quota error (429) -> must safely fall back to original text
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), { status: 429 }))
    )

    const failRes = await paraphraseMonevDraft(original, 'AIzaSyTestKey123')
    expect(failRes.ok).toBe(false)
    expect(failRes.paraphrased).toBe(false)
    expect(failRes.draft).toEqual(original)
    expect(failRes.error).toContain('429')
  })

  it('uses rotated Bank Template + AI paraphrase in cron and persists last_template_index', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T10:05:00Z')) // 17:05 WIB

    const encToken = encryptToken('tok_tpl_ai', process.env.CLOUD_ENCRYPTION_KEY)
    const encGemini = encryptToken('AIzaSyUserGeminiKey', process.env.CLOUD_ENCRYPTION_KEY)
    const patchCalls = []
    let submittedPayload = null

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && (!init.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                portal_user_id: 'u-tpl',
                participant_name: 'Peserta Template',
                encrypted_token: encToken,
                encrypted_gemini_key: encGemini,
                ai_paraphrase_enabled: true,
                log_templates: [
                  {
                    id: 'tpl-1',
                    activity_log: 'Template satu aktivitas harian magang untuk pengujian rotasi.',
                    lesson_learned: 'Template satu pembelajaran harian.',
                    obstacles: 'Template satu tidak ada kendala.'
                  },
                  {
                    id: 'tpl-2',
                    activity_log: 'Template dua mengerjakan integrasi backend dan dokumentasi API.',
                    lesson_learned: 'Template dua memahami struktur API dan validasi data.',
                    obstacles: 'Template dua kendala minor terselesaikan.'
                  }
                ],
                last_template_index: 0,
                work_days: [1, 2, 3, 4, 5, 6, 7],
                timezone: 'WIB',
                auto_fill_time: '17:00'
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (u.includes('/rest/v1/cloud_autofill_subscriptions') && init.method === 'PATCH') {
          patchCalls.push(JSON.parse(String(init.body)))
          return new Response(null, { status: 204 })
        }
        if (u.endsWith('/users/me/home')) {
          return new Response(JSON.stringify({ data: { has_attendance: false, is_holiday: false } }), {
            status: 200
          })
        }
        if (u.includes('generativelanguage.googleapis.com')) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          activity_log:
                            'Menyelesaikan integrasi layanan backend serta menyusun dokumentasi API secara lengkap dan terstruktur sesuai standar tim.',
                          lesson_learned:
                            'Memperoleh pemahaman mendalam tentang arsitektur REST API serta teknik validasi data yang andal untuk aplikasi produksi.',
                          obstacles:
                            'Terdapat kendala kecil terkait penyesuaian format data yang berhasil segera diatasi melalui koordinasi bersama mentor.'
                        })
                      }
                    ]
                  }
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (u.endsWith('/attendances/with-daily-log')) {
          submittedPayload = JSON.parse(String(init.body))
          return new Response(JSON.stringify({ ok: true }), { status: 201 })
        }
        return new Response('{}', { status: 404 })
      })
    )

    const res = createMockRes()
    await cronHandler({ headers: { authorization: 'Bearer cron_secret_test' } }, res)

    expect(res.statusCode).toBe(200)
    expect(res.body.results[0].status).toBe('submitted')
    expect(res.body.results[0].draftSource).toBe('template')
    expect(res.body.results[0].paraphrased).toBe(true)
    expect(submittedPayload.activity_log).toContain('Menyelesaikan integrasi layanan backend')
    expect(patchCalls[0].last_template_index).toBe(1)
  })

  it('does not leak raw Supabase error details in HTTP 502 responses', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        if (String(url).endsWith('/users/me')) {
          return new Response(
            JSON.stringify({ data: { id: 'usr-502', name: 'Tester' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response('relation "cloud_autofill_subscriptions" violates constraint', {
          status: 500
        })
      })
    )

    const res = createMockRes()
    await cloudHandler(
      { method: 'GET', headers: { authorization: 'Bearer valid_tok' } },
      res
    )
    expect(res.statusCode).toBe(502)
    expect(res.body.error).not.toContain('cloud_autofill_subscriptions')
    expect(res.body.error).not.toContain('violates constraint')
    errSpy.mockRestore()
  })

  it('requires Authorization header on monev-proxy for non-public endpoints', async () => {
    const noAuthRes = createMockRes()
    await proxyHandler(
      { method: 'GET', headers: {}, query: { path: 'users/me' } },
      noAuthRes
    )
    expect(noAuthRes.statusCode).toBe(401)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }))
    )
    const holidaysRes = createMockRes()
    await proxyHandler(
      { method: 'GET', headers: {}, query: { path: 'holidays' } },
      holidaysRes
    )
    expect(holidaysRes.statusCode).toBe(200)
  })

  it('does not fall back to CRON_SECRET when CLOUD_ENCRYPTION_KEY is missing', () => {
    delete process.env.CLOUD_ENCRYPTION_KEY
    process.env.CRON_SECRET = 'cron_only_secret'
    const cfg = getSupabaseConfig()
    expect(cfg.encryptionSecret).toBe('')
    expect(cfg.isConfigured).toBe(false)
  })
})
