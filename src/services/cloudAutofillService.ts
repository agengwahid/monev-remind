import { Capacitor } from '@capacitor/core'
import { isBrowserExtension } from '@/services/monevPortalService'
import type { CloudAutofillState, DailyLogTemplate, TimezoneLabel } from '@/types/app'

export const DEFAULT_CLOUD_AUTOFILL_STATE: CloudAutofillState = {
  supported: false,
  configured: false,
  loading: false,
  enabled: false,
  hasRefreshCookie: false,
  hasGeminiKey: false,
  aiParaphraseEnabled: false,
  logTemplates: [],
  autoFillTime: '23:00',
  lastStatus: '',
  lastRunDate: '',
  lastError: '',
  message: ''
}

export function isCloudAutofillWebSupported(): boolean {
  if (typeof window === 'undefined') return false
  if (Capacitor.isNativePlatform()) return false
  if (isBrowserExtension()) return false
  return true
}

function getCloudApiEndpoint(): string {
  const base =
    typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL
      ? import.meta.env.BASE_URL
      : '/'
  return base === './' ? './api/cloud-autofill' : '/api/cloud-autofill'
}

interface CloudApiPayload {
  configured?: boolean
  enabled?: boolean
  hasRefreshCookie?: boolean
  hasGeminiKey?: boolean
  aiParaphraseEnabled?: boolean
  logTemplates?: DailyLogTemplate[]
  autoFillTime?: string
  lastStatus?: string
  lastRunDate?: string
  lastError?: string
  message?: string
  error?: string
  ok?: boolean
  paraphrased?: boolean
  draft?: {
    activity_log: string
    lesson_learned: string
    obstacles: string
  }
}

export async function fetchCloudAutofillStatus(
  accessToken?: string
): Promise<CloudAutofillState> {
  if (!isCloudAutofillWebSupported()) {
    return { ...DEFAULT_CLOUD_AUTOFILL_STATE }
  }

  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    const clean = accessToken?.replace(/^Bearer\s+/i, '').trim()
    if (clean) {
      headers.Authorization = `Bearer ${clean}`
    }

    const res = await fetch(getCloudApiEndpoint(), { method: 'GET', headers })
    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
      return { ...DEFAULT_CLOUD_AUTOFILL_STATE }
    }

    const data = (await res.json()) as CloudApiPayload
    if (!data.configured) {
      return {
        ...DEFAULT_CLOUD_AUTOFILL_STATE,
        supported: true,
        configured: false
      }
    }

    return {
      supported: true,
      configured: true,
      loading: false,
      enabled: Boolean(data.enabled),
      hasRefreshCookie: Boolean(data.hasRefreshCookie),
      hasGeminiKey: Boolean(data.hasGeminiKey),
      aiParaphraseEnabled: Boolean(data.aiParaphraseEnabled),
      logTemplates: Array.isArray(data.logTemplates) ? data.logTemplates : [],
      autoFillTime: data.autoFillTime || '23:00',
      lastStatus: data.lastStatus || '',
      lastRunDate: data.lastRunDate || '',
      lastError: data.lastError || data.error || '',
      message: data.message || ''
    }
  } catch {
    return { ...DEFAULT_CLOUD_AUTOFILL_STATE }
  }
}

export async function mutateCloudAutofill(
  action: 'enable' | 'disable' | 'sync',
  payload: {
    accessToken?: string
    refreshCookie?: string | null
    geminiApiKey?: string | null
    aiParaphraseEnabled?: boolean
    logTemplates?: readonly DailyLogTemplate[]
    consentAccepted?: boolean
    telegramChatId?: string
    workDays?: ReadonlyArray<number>
    timezone?: TimezoneLabel
    autoFillTime?: string
    holidayOverrideDate?: string | null
  }
): Promise<{
  ok: boolean
  configured: boolean
  enabled: boolean
  hasRefreshCookie?: boolean
  hasGeminiKey?: boolean
  aiParaphraseEnabled?: boolean
  logTemplates?: DailyLogTemplate[]
  autoFillTime?: string
  lastStatus?: string
  lastRunDate?: string
  message: string
}> {
  if (!isCloudAutofillWebSupported()) {
    return {
      ok: false,
      configured: false,
      enabled: false,
      message: 'Auto-Isi Cloud hanya tersedia di versi Web/PWA.'
    }
  }

  const clean = payload.accessToken?.replace(/^Bearer\s+/i, '').trim()
  if (!clean) {
    return {
      ok: false,
      configured: true,
      enabled: false,
      message: 'Token sesi MagangHub belum tersedia. Silakan login ulang.'
    }
  }

  try {
    const res = await fetch(getCloudApiEndpoint(), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clean}`
      },
      body: JSON.stringify({
        action,
        ...(payload.refreshCookie !== undefined
          ? { refreshCookie: payload.refreshCookie }
          : {}),
        ...(payload.geminiApiKey !== undefined
          ? { geminiApiKey: payload.geminiApiKey }
          : {}),
        ...(payload.aiParaphraseEnabled !== undefined
          ? { aiParaphraseEnabled: payload.aiParaphraseEnabled }
          : {}),
        ...(payload.logTemplates !== undefined
          ? { logTemplates: [...payload.logTemplates] }
          : {}),
        ...(payload.consentAccepted !== undefined
          ? { consentAccepted: payload.consentAccepted }
          : {}),
        telegramChatId: payload.telegramChatId || '',
        workDays: payload.workDays ? [...payload.workDays] : [1, 2, 3, 4, 5],
        timezone: payload.timezone || 'WIB',
        autoFillTime: payload.autoFillTime || '23:00',
        holidayOverrideDate: payload.holidayOverrideDate || ''
      })
    })

    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        configured: false,
        enabled: false,
        message: 'Server saat ini belum mendukung fungsi Cloud Auto-Fill.'
      }
    }

    const data = (await res.json()) as CloudApiPayload
    if (!res.ok) {
      return {
        ok: false,
        configured: data.configured !== false,
        enabled: false,
        message: data.error || `Gagal menghubungi server (${res.status}).`
      }
    }

    return {
      ok: true,
      configured: Boolean(data.configured),
      enabled: Boolean(data.enabled),
      hasRefreshCookie: Boolean(data.hasRefreshCookie),
      hasGeminiKey: Boolean(data.hasGeminiKey),
      aiParaphraseEnabled: Boolean(data.aiParaphraseEnabled),
      logTemplates: Array.isArray(data.logTemplates) ? data.logTemplates : undefined,
      autoFillTime: data.autoFillTime || payload.autoFillTime || '23:00',
      lastStatus: data.lastStatus || '',
      lastRunDate: data.lastRunDate || '',
      message: data.message || ''
    }
  } catch {
    return {
      ok: false,
      configured: true,
      enabled: false,
      message: 'Gagal terhubung ke server Cloud Auto-Fill.'
    }
  }
}

export async function testCloudParaphrase(payload: {
  accessToken?: string
  geminiApiKey?: string
  draft?: {
    activity_log: string
    lesson_learned: string
    obstacles: string
  }
}): Promise<{
  ok: boolean
  paraphrased: boolean
  draft?: {
    activity_log: string
    lesson_learned: string
    obstacles: string
  }
  message: string
}> {
  if (!isCloudAutofillWebSupported()) {
    return {
      ok: false,
      paraphrased: false,
      message: 'Tes AI Parafrase hanya tersedia di versi Web/PWA.'
    }
  }

  const clean = payload.accessToken?.replace(/^Bearer\s+/i, '').trim()
  if (!clean) {
    return {
      ok: false,
      paraphrased: false,
      message: 'Token sesi MagangHub belum tersedia. Silakan login ulang.'
    }
  }

  try {
    const res = await fetch(getCloudApiEndpoint(), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clean}`
      },
      body: JSON.stringify({
        action: 'test-paraphrase',
        ...(payload.geminiApiKey?.trim() ? { geminiApiKey: payload.geminiApiKey.trim() } : {}),
        ...(payload.draft ? { draft: payload.draft } : {})
      })
    })

    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        paraphrased: false,
        message: 'Server saat ini belum mendukung fitur Tes AI Parafrase.'
      }
    }

    const data = (await res.json()) as CloudApiPayload
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        paraphrased: false,
        draft: data.draft,
        message: data.error || `Tes parafrase gagal (${res.status}).`
      }
    }

    return {
      ok: true,
      paraphrased: Boolean(data.paraphrased),
      draft: data.draft,
      message: data.message || 'Parafrase berhasil!'
    }
  } catch {
    return {
      ok: false,
      paraphrased: false,
      message: 'Gagal terhubung ke server untuk tes AI Parafrase.'
    }
  }
}
