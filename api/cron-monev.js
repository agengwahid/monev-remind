/**
 * Vercel Cron Job — Auto-Fill Monev Pukul 23:00 WIB
 * Berjalan otomatis sesuai jadwal di vercel.json (Setiap hari pukul 16:00 UTC = 23:00 WIB).
 * Menggabungkan akun statis di Environment Variables + peserta opt-in di database Supabase.
 */

import { timingSafeEqual } from 'node:crypto'
import { paraphraseMonevDraft, selectRotatedTemplate } from './_lib/logQuality.js'
import {
  decryptToken,
  encryptToken,
  getSupabaseConfig,
  listActiveCloudSubscriptions,
  refreshKemnakerSession,
  updateCloudSubscriptionRunStatus
} from './_lib/supabaseCloud.js'

function isValidBearerSecret(authHeader, secret) {
  const expected = `Bearer ${secret}`
  const provided = String(authHeader || '')
  const expectedBuf = Buffer.from(expected, 'utf8')
  const providedBuf = Buffer.from(provided, 'utf8')
  if (expectedBuf.length !== providedBuf.length) return false
  return timingSafeEqual(expectedBuf, providedBuf)
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const KEMNAKER_API_BASE = 'https://monev-api.maganghub.kemnaker.go.id/api/v1'
const MONEV_MIN_CHARS = 100

const DEFAULT_LOGS = {
  activity:
    'Melaksanakan rangkaian kegiatan operasional harian magang sesuai arahan mentor serta memastikan seluruh target tugas selesai tepat waktu.',
  lesson:
    'Memperoleh pemahaman praktis mengenai alur kerja tim, koordinasi operasional, komunikasi profesional, serta standar penyelesaian tugas harian di lingkungan magang.',
  obstacles:
    'Tidak terdapat kendala signifikan selama pelaksanaan kegiatan hari ini; seluruh koordinasi pekerjaan dan penyelesaian tugas bersama tim berjalan lancar sesuai rencana.'
}

const PAD_SUFFIX = {
  activity:
    'Kegiatan dilaksanakan secara konsisten bersama tim sesuai arahan mentor lapangan dan target evaluasi harian program magang.',
  lesson:
    'Pembelajaran ini meningkatkan pemahaman terhadap alur kerja tim, standar kualitas operasional, serta ketepatan koordinasi harian di tempat magang.',
  obstacles:
    'Kendala yang ditemui dapat diatasi dengan baik melalui koordinasi bersama mentor dan rekan tim sehingga seluruh tugas harian tetap berjalan lancar.'
}

function padText(text, kind) {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim()
  if (cleaned.length >= MONEV_MIN_CHARS) return cleaned
  if (!cleaned) return DEFAULT_LOGS[kind]
  const sep = /[.!?]$/.test(cleaned) ? ' ' : '. '
  return `${cleaned}${sep}${PAD_SUFFIX[kind]}`
}

function getMonthStartsFromDateKey(todayKey) {
  const [yearStr, monthStr] = todayKey.split('-')
  const year = Number(yearStr)
  const month = Number(monthStr)
  const curMonth = `${year}-${String(month).padStart(2, '0')}-01`
  const prevYear = month === 1 ? year - 1 : year
  const prevMon = month === 1 ? 12 : month - 1
  const prevMonth = `${prevYear}-${String(prevMon).padStart(2, '0')}-01`
  return { curMonth, prevMonth }
}

const TZ_MAP = {
  WIB: 'Asia/Jakarta',
  WITA: 'Asia/Makassar',
  WIT: 'Asia/Jayapura'
}

function getZonedNowParts(now, tzLabel = 'WIB') {
  const timeZone = TZ_MAP[tzLabel] || TZ_MAP.WIB
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now)

  const get = (type) => parts.find((p) => p.type === type)?.value || '00'
  const dateKey = `${get('year')}-${get('month')}-${get('day')}`
  const hour = Number(get('hour'))
  const minute = Number(get('minute'))
  const dt = new Date(`${dateKey}T12:00:00Z`)
  const day = dt.getUTCDay()
  const isoWeekday = day === 0 ? 7 : day

  return {
    dateKey,
    hour,
    minute,
    minutes: hour * 60 + minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    isoWeekday
  }
}

function parseAutoFillMinutes(hhmm = '23:00') {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim())
  if (!match) return 23 * 60
  return Number(match[1]) * 60 + Number(match[2])
}

async function fetchLatestDailyLog(userId, todayKey, headers) {
  const { curMonth, prevMonth } = getMonthStartsFromDateKey(todayKey)

  for (const monthStart of [curMonth, prevMonth]) {
    const logsRes = await fetch(
      `${KEMNAKER_API_BASE}/daily-logs?participant_id=${encodeURIComponent(userId)}&date=${monthStart}&limit=100`,
      { headers }
    )
    if (!logsRes.ok) continue

    const logsJson = await logsRes.json().catch(() => ({}))
    const logsList = Array.isArray(logsJson.data) ? logsJson.data : []
    const validLogs = logsList
      .filter(
        (l) =>
          l.date &&
          l.date.slice(0, 10) < todayKey &&
          typeof l.activity_log === 'string' &&
          l.activity_log.trim().length > 0
      )
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))

    if (validLogs.length > 0) {
      return validLogs[0]
    }
  }

  return null
}

async function sendTelegramAlert(botToken, chatId, message) {
  if (!botToken || !chatId) return
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML'
      })
    })
  } catch (err) {
    console.warn('[Telegram Alert Error]:', err)
  }
}

async function processAccount(acc, todayKey, weekday, globalBotToken) {
  const token = (acc.token || '').replace(/^Bearer\s+/i, '').trim()
  const name = acc.name || 'Peserta'
  const safeName = escapeHtml(name)
  const timeLabel = escapeHtml(`${acc.autoFillTime || '23:00'} ${acc.timezone || 'WIB'}`)
  const chatId = acc.telegramChatId || process.env.TELEGRAM_CHAT_ID

  if (!token) {
    return { name, status: 'skipped', reason: 'Token kosong' }
  }

  if (acc.holidayOverrideDate && acc.holidayOverrideDate === todayKey) {
    return { name, status: 'off_day', note: 'Mode Libur Hari Ini aktif di pengaturan peserta' }
  }

  if (Array.isArray(acc.workDays) && acc.workDays.length > 0 && !acc.workDays.includes(weekday)) {
    return { name, status: 'off_day', note: 'Bukan hari kerja aktif di jadwal peserta' }
  }

  let activeToken = token
  let refreshedToken = ''
  let refreshedCookie = ''

  const buildHeaders = (bearerToken) => ({
    Accept: 'application/json',
    Authorization: `Bearer ${bearerToken}`,
    Origin: 'https://monev.maganghub.kemnaker.go.id',
    Referer: 'https://monev.maganghub.kemnaker.go.id/'
  })

  try {
    let headers = buildHeaders(activeToken)
    let homeRes = await fetch(`${KEMNAKER_API_BASE}/users/me/home`, { headers })

    let refreshFailureReason = ''
    if ((homeRes.status === 401 || homeRes.status === 403) && acc.refreshCookie) {
      const refreshed = await refreshKemnakerSession(acc.refreshCookie)
      if (refreshed.ok && refreshed.accessToken) {
        activeToken = refreshed.accessToken
        refreshedToken = refreshed.accessToken
        refreshedCookie = refreshed.mergedCookieHeader || acc.refreshCookie
        headers = buildHeaders(activeToken)
        homeRes = await fetch(`${KEMNAKER_API_BASE}/users/me/home`, { headers })
        if (homeRes.status === 401 || homeRes.status === 403) {
          refreshFailureReason = `Token hasil refresh tetap ditolak (HTTP ${homeRes.status})`
        }
      } else {
        refreshFailureReason = refreshed.error || `Refresh gagal (HTTP ${refreshed.status || 401})`
      }
    } else if (homeRes.status === 401 || homeRes.status === 403) {
      refreshFailureReason = 'Belum ada Refresh Cookie tersimpan'
    }

    if (homeRes.status === 401 || homeRes.status === 403) {
      const detailNote = refreshFailureReason
        ? `Sesi MagangHub habis (${refreshFailureReason})`
        : 'Sesi MagangHub habis'
      await sendTelegramAlert(
        globalBotToken,
        chatId,
        `⚠️ <b>Auto-Monev ${timeLabel} Gagal untuk ${safeName}</b>\n${escapeHtml(detailNote)}. Silakan login ulang di aplikasi/PWA dan aktifkan kembali Auto-Isi Cloud.`
      )
      return { name, status: 'session_expired', note: detailNote }
    }

    if (!homeRes.ok) {
      return {
        name,
        status: 'error',
        httpStatus: homeRes.status,
        note: 'Gagal mengecek status portal Kemnaker',
        refreshedToken,
        refreshedCookie
      }
    }

    const homeJson = await homeRes.json().catch(() => ({}))
    const homeData = homeJson.data || homeJson

    if (homeData.has_attendance) {
      return {
        name,
        status: 'already_filled',
        note: 'Sudah diisi sebelumnya',
        refreshedToken,
        refreshedCookie
      }
    }

    if (homeData.is_scheduled_off_day || homeData.is_holiday) {
      return {
        name,
        status: 'off_day',
        note: 'Hari libur / tidak ada jadwal',
        refreshedToken,
        refreshedCookie
      }
    }

    let sourceDraft = null
    let nextTemplateIndex
    let draftSource = 'default'
    let copiedFromDate = 'default'

    const rotated = selectRotatedTemplate(acc.logTemplates, acc.lastTemplateIndex)
    if (rotated) {
      sourceDraft = rotated.template
      nextTemplateIndex = rotated.nextIndex
      draftSource = 'template'
      copiedFromDate = `template#${rotated.nextIndex + 1}`
    } else {
      const userRes = await fetch(`${KEMNAKER_API_BASE}/users/me`, { headers })
      const userJson = userRes.ok ? await userRes.json().catch(() => ({})) : {}
      const userId = userJson.data?.id || userJson.id
      const draft = userId ? await fetchLatestDailyLog(userId, todayKey, headers) : null
      if (draft) {
        sourceDraft = draft
        draftSource = 'previous_log'
        copiedFromDate = draft.date?.slice(0, 10) || 'previous_log'
      }
    }

    let finalDraft = {
      activity_log: padText(sourceDraft?.activity_log, 'activity'),
      lesson_learned: padText(sourceDraft?.lesson_learned, 'lesson'),
      obstacles: padText(sourceDraft?.obstacles, 'obstacles')
    }

    let paraphrased = false
    if (acc.aiParaphraseEnabled && acc.geminiApiKey) {
      const aiRes = await paraphraseMonevDraft(finalDraft, acc.geminiApiKey)
      if (aiRes.ok && aiRes.paraphrased) {
        finalDraft = {
          activity_log: padText(aiRes.draft.activity_log, 'activity'),
          lesson_learned: padText(aiRes.draft.lesson_learned, 'lesson'),
          obstacles: padText(aiRes.draft.obstacles, 'obstacles')
        }
        paraphrased = true
      } else if (aiRes.error) {
        console.warn(`[Auto-Monev AI Fallback] ${name}:`, aiRes.error)
      }
    }

    const payload = {
      date: todayKey,
      status: 'PRESENT',
      activity_log: finalDraft.activity_log,
      lesson_learned: finalDraft.lesson_learned,
      obstacles: finalDraft.obstacles
    }

    const postRes = await fetch(`${KEMNAKER_API_BASE}/attendances/with-daily-log`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })

    if (postRes.ok) {
      const modeTag = paraphrased
        ? `${draftSource === 'template' ? 'Bank Template' : 'Log Kemarin'} + AI Parafrase`
        : draftSource === 'template'
          ? 'Bank Template'
          : 'Log Kemarin'
      await sendTelegramAlert(
        globalBotToken,
        chatId,
        `✅ <b>Auto-Monev ${timeLabel} Berhasil (${safeName})</b>\nAbsensi tanggal ${todayKey} telah berhasil diisi otomatis ke portal MagangHub Kemnaker (${escapeHtml(modeTag)}).`
      )
      return {
        name,
        status: 'submitted',
        date: todayKey,
        copiedFromDate,
        draftSource,
        paraphrased,
        nextTemplateIndex,
        refreshedToken,
        refreshedCookie
      }
    }

    const postErr = await postRes.text().catch(() => '')
    await sendTelegramAlert(
      globalBotToken,
      chatId,
      `❌ <b>Auto-Monev ${timeLabel} Gagal (${safeName})</b>\nServer Kemnaker merespons status ${postRes.status}.`
    )
    return {
      name,
      status: 'error',
      httpStatus: postRes.status,
      error: postErr,
      refreshedToken,
      refreshedCookie
    }
  } catch (err) {
    return { name, status: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET
  if (process.env.VERCEL && !cronSecret) {
    return res.status(401).json({
      error: 'CRON_SECRET belum diatur di Vercel Environment Variables.'
    })
  }
  if (cronSecret && !isValidBearerSecret(req.headers.authorization, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized: Invalid CRON_SECRET' })
  }

  const now = new Date()
  const wibNow = getZonedNowParts(now, 'WIB')
  const todayKey = wibNow.dateKey
  const forceAll = req.query?.force === '1'
  const globalBotToken = process.env.TELEGRAM_BOT_TOKEN

  const accounts = []
  const seenTokens = new Set()

  if (process.env.MONEV_ACCOUNTS) {
    try {
      const parsed = JSON.parse(process.env.MONEV_ACCOUNTS)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const clean = String(item?.token || '').replace(/^Bearer\s+/i, '').trim()
          if (clean && !seenTokens.has(clean)) {
            seenTokens.add(clean)
            accounts.push({ ...item, token: clean, source: 'env' })
          }
        }
      }
    } catch {
      console.warn('Gagal parse MONEV_ACCOUNTS JSON')
    }
  }

  if (accounts.length === 0 && process.env.MONEV_ACCESS_TOKEN) {
    const clean = String(process.env.MONEV_ACCESS_TOKEN).replace(/^Bearer\s+/i, '').trim()
    if (clean) {
      seenTokens.add(clean)
      accounts.push({
        name: 'Peserta',
        token: clean,
        telegramChatId: process.env.TELEGRAM_CHAT_ID,
        source: 'env'
      })
    }
  }

  const supabaseCfg = getSupabaseConfig()
  const preFailures = []
  let skippedNotDue = 0

  if (supabaseCfg.isConfigured) {
    try {
      const rows = await listActiveCloudSubscriptions()
      for (const row of rows) {
        const userTz = ['WIB', 'WITA', 'WIT'].includes(row.timezone) ? row.timezone : 'WIB'
        const userNow = getZonedNowParts(now, userTz)
        const userAutoFillTime = row.auto_fill_time || '23:00'

        if (
          row.last_run_date === userNow.dateKey &&
          (row.last_status === 'submitted' ||
            row.last_status === 'already_filled' ||
            row.last_status === 'off_day')
        ) {
          continue
        }

        if (!forceAll && userNow.minutes < parseAutoFillMinutes(userAutoFillTime)) {
          skippedNotDue++
          continue
        }

        try {
          const plainToken = decryptToken(row.encrypted_token, supabaseCfg.encryptionSecret)
            .replace(/^Bearer\s+/i, '')
            .trim()
          const plainRefreshCookie = row.encrypted_refresh_cookie
            ? decryptToken(row.encrypted_refresh_cookie, supabaseCfg.encryptionSecret).trim()
            : ''
          let plainGeminiKey = ''
          if (row.encrypted_gemini_key) {
            try {
              plainGeminiKey = decryptToken(
                row.encrypted_gemini_key,
                supabaseCfg.encryptionSecret
              ).trim()
            } catch {
              plainGeminiKey = ''
            }
          }
          if (!plainToken || seenTokens.has(plainToken)) continue
          seenTokens.add(plainToken)
          accounts.push({
            source: 'supabase',
            portalUserId: row.portal_user_id,
            name: row.participant_name || 'Peserta PWA',
            token: plainToken,
            refreshCookie: plainRefreshCookie || undefined,
            geminiApiKey: plainGeminiKey || undefined,
            aiParaphraseEnabled: Boolean(row.ai_paraphrase_enabled),
            logTemplates: Array.isArray(row.log_templates) ? row.log_templates : [],
            lastTemplateIndex:
              Number.isInteger(Number(row.last_template_index))
                ? Number(row.last_template_index)
                : -1,
            telegramChatId: row.telegram_chat_id || undefined,
            workDays: Array.isArray(row.work_days) ? row.work_days : undefined,
            timezone: userTz,
            autoFillTime: userAutoFillTime,
            targetDateKey: userNow.dateKey,
            targetWeekday: userNow.isoWeekday,
            holidayOverrideDate: row.holiday_override_date || undefined
          })
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Gagal dekripsi token'
          preFailures.push({
            name: row.participant_name || row.portal_user_id,
            status: 'error',
            error: errMsg
          })
          await updateCloudSubscriptionRunStatus(row.portal_user_id, {
            enabled: false,
            last_status: 'error',
            last_run_date: userNow.dateKey,
            last_error: errMsg
          })
        }
      }
    } catch (err) {
      preFailures.push({
        name: 'supabase_fetch',
        status: 'error',
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  if (accounts.length === 0 && preFailures.length === 0) {
    return res.status(200).json({
      success: true,
      executionTimeWIB: `${wibNow.dateKey} ${wibNow.hhmm}`,
      skippedNotDue,
      totalAccounts: 0,
      results: [],
      message:
        skippedNotDue > 0
          ? `${skippedNotDue} peserta aktif belum memasuki jam auto-isi masing-masing.`
          : 'Tidak ada akun Env maupun peserta aktif Cloud Auto-Fill untuk diproses.'
    })
  }

  const BATCH_SIZE = 10
  const processed = []
  for (let i = 0; i < accounts.length; i += BATCH_SIZE) {
    const batch = accounts.slice(i, i + BATCH_SIZE)
    const batchResults = await Promise.all(
      batch.map(async (acc) => {
        const accDateKey = acc.targetDateKey || todayKey
        const accWeekday = acc.targetWeekday || wibNow.isoWeekday
        const result = await processAccount(acc, accDateKey, accWeekday, globalBotToken)
        if (acc.source === 'supabase' && acc.portalUserId) {
          const isFailure = result.status === 'error' || result.status === 'session_expired'
          const patch = {
            last_status: result.status,
            last_run_date: accDateKey,
            last_error: isFailure ? result.error || result.note || 'Gagal diproses' : null,
            ...(result.status === 'session_expired' ? { enabled: false } : {})
          }
          if (result.refreshedToken) {
            patch.encrypted_token = encryptToken(
              result.refreshedToken,
              supabaseCfg.encryptionSecret
            )
          }
          if (result.refreshedCookie) {
            patch.encrypted_refresh_cookie = encryptToken(
              result.refreshedCookie,
              supabaseCfg.encryptionSecret
            )
          }
          if (result.status === 'submitted' && typeof result.nextTemplateIndex === 'number') {
            patch.last_template_index = result.nextTemplateIndex
          }
          await updateCloudSubscriptionRunStatus(acc.portalUserId, patch)
        }
        // Never leak rotated tokens/cookies in HTTP response
        const { refreshedToken: _rt, refreshedCookie: _rc, ...safeResult } = result
        return safeResult
      })
    )
    processed.push(...batchResults)
  }

  const results = [...preFailures, ...processed]

  return res.status(200).json({
    success: true,
    executionTimeWIB: `${wibNow.dateKey} ${wibNow.hhmm}`,
    skippedNotDue,
    totalAccounts: results.length,
    results
  })
}
