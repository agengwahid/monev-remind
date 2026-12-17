import { computed, readonly, ref, shallowRef } from 'vue'
import {
  DEFAULT_ALARMS,
  DEFAULT_PROFILE,
  DEFAULT_SCHEDULE,
  db,
  seedInitialData
} from '@/db/database'
import {
  syncNativeAlarms,
  triggerImmediateAlert
} from '@/services/capacitorBridge'
import {
  autoSubmitMonevFromYesterday,
  checkMonevTodayStatus,
  clearPortalSessionCookie,
  computeInitials,
  findLatestDailyLogPayload,
  mapOffDaysToWorkDays,
  normalizeDailyLogDraftForSubmit,
  openMonevPortalInApp,
  syncNativeAutoFillSchedule,
  type AutoFillMonevResult,
  type LatestDailyLogDraft,
  type MonevStatusCheckResult
} from '@/services/monevPortalService'
import {
  DEFAULT_CLOUD_AUTOFILL_STATE,
  fetchCloudAutofillStatus,
  isCloudAutofillWebSupported,
  mutateCloudAutofill,
  testCloudParaphrase
} from '@/services/cloudAutofillService'
import { sendTelegramReminder } from '@/services/telegramService'
import type {
  AlarmRule,
  CloudAutofillState,
  DailyLogTemplate,
  InternProfile,
  MonevRecord,
  NotificationLog,
  ScheduleConfig
} from '@/types/app'
import {
  getNationalHolidayName,
  isSessionLikelyExpired,
  isWorkdayActive,
  shouldTriggerCatchUp,
  syncAlarmRuleDisplay,
  toZonedDateKey
} from '@/utils/dateTime'

const isInitialized = shallowRef(false)
const isLoading = shallowRef(true)
const isSyncingPortal = shallowRef(false)
const isAutoFilling = shallowRef(false)

const profile = ref<InternProfile>({ ...DEFAULT_PROFILE })
const schedule = ref<ScheduleConfig>({ ...DEFAULT_SCHEDULE })
const alarms = ref<AlarmRule[]>([...DEFAULT_ALARMS])
const records = ref<MonevRecord[]>([])
const notifications = ref<NotificationLog[]>([])
const cloudState = ref<CloudAutofillState>({ ...DEFAULT_CLOUD_AUTOFILL_STATE })

function createDefaultTodayRecord(dateKey: string): MonevRecord {
  return {
    date: dateKey,
    status: 'belum',
    filledAt: null,
    isHolidayOverride: false
  }
}

export function useMagangStore() {
  const todayKey = computed(() =>
    toZonedDateKey(new Date(), schedule.value.timezone)
  )

  const todayRecord = computed<MonevRecord>(() => {
    const found = records.value.find((r) => r.date === todayKey.value)
    return found ?? createDefaultTodayRecord(todayKey.value)
  })

  const latestLogDraft = computed<LatestDailyLogDraft | null>(() =>
    findLatestDailyLogPayload(records.value, todayKey.value)
  )

  const nationalHolidayToday = computed(() =>
    getNationalHolidayName(todayKey.value)
  )

  const isTodayWorkday = computed(() =>
    isWorkdayActive(new Date(), schedule.value, todayRecord.value)
  )

  const activeAlarmsCount = computed(
    () => alarms.value.filter((a) => a.enabled).length
  )

  const unreadNotificationsCount = computed(
    () => notifications.value.filter((n) => !n.read).length
  )

  const isSessionExpired = computed(() => {
    if (profile.value.portalSyncState === 'session_expired') return true
    if (profile.value.portalSyncState === 'connected') {
      return isSessionLikelyExpired(
        profile.value.sessionLastVerifiedAt,
        profile.value.sessionTimeoutHours
      )
    }
    return false
  })

  const isAuthenticated = computed(() => {
    if (profile.value.portalSyncState === 'connected') return true
    if (
      profile.value.portalSyncState === 'unavailable' &&
      Boolean(profile.value.portalUserId || profile.value.sessionLastVerifiedAt)
    ) {
      return true
    }
    return false
  })

  const isCatchUpNeeded = computed(() =>
    shouldTriggerCatchUp(new Date(), schedule.value, todayRecord.value)
  )

  const complianceStats = computed(() => {
    const activeRecords = records.value.filter((r) => r.status !== 'libur')
    const filled = activeRecords.filter((r) => r.status === 'terisi').length
    const onLeave = activeRecords.filter((r) => r.status === 'izin').length
    const missed = activeRecords.filter((r) => r.status === 'terlewat').length
    const unfilled = activeRecords.filter((r) => r.status === 'belum').length
    const holiday = records.value.filter((r) => r.status === 'libur').length
    const total = activeRecords.length
    const percentage =
      total === 0
        ? 0
        : Math.min(100, Math.round(((filled + onLeave) / total) * 100))
    return { filled, onLeave, missed, unfilled, holiday, total, percentage }
  })

  async function initStore(): Promise<void> {
    if (isInitialized.value) return
    isLoading.value = true
    try {
      await seedInitialData()
      await reloadAll()
      await syncNativeAutoFillSchedule(
        schedule.value.autoFillAt2300,
        schedule.value.autoFillTime
      )
      if (isCloudAutofillWebSupported()) {
        refreshCloudAutofillStatus().catch(() => {})
      }
      isInitialized.value = true
    } catch {
      alarms.value = [...DEFAULT_ALARMS]
      isInitialized.value = true
    } finally {
      isLoading.value = false
    }
  }

  async function reloadAll(): Promise<void> {
    const [p, s, al, rec, notif] = await Promise.all([
      db.profile.get('default'),
      db.schedule.get('default'),
      db.alarms.toArray(),
      db.records.orderBy('date').reverse().toArray(),
      db.notifications.orderBy('id').reverse().limit(50).toArray()
    ])

    if (p) profile.value = { ...DEFAULT_PROFILE, ...p }
    if (s) schedule.value = { ...DEFAULT_SCHEDULE, ...s }
    const tz = schedule.value.timezone
    const baseAlarms = al.length > 0 ? al : [...DEFAULT_ALARMS]
    alarms.value = baseAlarms.map((alarm) =>
      syncAlarmRuleDisplay(alarm, alarm.time, tz)
    )
    records.value = rec
    notifications.value = notif
  }

  async function syncAlarmsToDevice(): Promise<void> {
    await syncNativeAlarms(
      alarms.value,
      schedule.value,
      todayRecord.value.status === 'terisi',
      todayRecord.value
    )
    await syncNativeAutoFillSchedule(
      schedule.value.autoFillAt2300,
      schedule.value.autoFillTime,
      {
        timezone: schedule.value.timezone,
        holidayOverrideDate: todayRecord.value.isHolidayOverride
          ? todayKey.value
          : null,
        workDays: schedule.value.workDays
      }
    )
  }

  async function toggleAlarm(alarmId: string): Promise<void> {
    const target = alarms.value.find((a) => a.id === alarmId)
    if (!target) return
    const updated: AlarmRule = { ...target, enabled: !target.enabled }
    await db.alarms.put(updated).catch(() => {})
    alarms.value = alarms.value.map((a) => (a.id === alarmId ? updated : a))
    await syncAlarmsToDevice()
  }

  async function updateAlarmTime(alarmId: string, time: string): Promise<void> {
    if (!time) return
    const target = alarms.value.find((a) => a.id === alarmId)
    if (!target) return
    const updated: AlarmRule = {
      ...syncAlarmRuleDisplay(target, time, schedule.value.timezone),
      lastTriggeredDate: target.time !== time ? undefined : target.lastTriggeredDate
    }
    await db.alarms.put(updated).catch(() => {})
    alarms.value = alarms.value.map((a) => (a.id === alarmId ? updated : a))
    if (target.kind === 'primary') {
      await updateSchedule({ monevCheckTime: time })
    } else {
      await syncAlarmsToDevice()
    }
  }

  async function updateAlarmRule(
    alarmId: string,
    patch: Partial<AlarmRule>
  ): Promise<void> {
    const target = alarms.value.find((a) => a.id === alarmId)
    if (!target) return
    let updated: AlarmRule = { ...target, ...patch }
    if (patch.time) {
      updated = syncAlarmRuleDisplay(
        updated,
        patch.time,
        schedule.value.timezone
      )
    }
    await db.alarms.put(updated).catch(() => {})
    alarms.value = alarms.value.map((a) => (a.id === alarmId ? updated : a))
    if (patch.time && target.kind === 'primary') {
      await updateSchedule({ monevCheckTime: patch.time })
    } else {
      await syncAlarmsToDevice()
    }
  }

  async function resetAlarmRule(alarmId: string): Promise<void> {
    const defaultItem = DEFAULT_ALARMS.find((a) => a.id === alarmId)
    if (!defaultItem) return
    const target = alarms.value.find((a) => a.id === alarmId)
    if (!target) return
    const updated: AlarmRule = {
      ...defaultItem,
      time: target.time,
      enabled: target.enabled
    }
    await db.alarms.put(updated).catch(() => {})
    alarms.value = alarms.value.map((a) => (a.id === alarmId ? updated : a))
    await syncAlarmsToDevice()
  }

  async function markAlarmTriggeredToday(alarmId: string): Promise<void> {
    const target = alarms.value.find((a) => a.id === alarmId)
    if (!target) return
    const updated: AlarmRule = { ...target, lastTriggeredDate: todayKey.value }
    await db.alarms.put(updated).catch(() => {})
    alarms.value = alarms.value.map((a) => (a.id === alarmId ? updated : a))
  }

  async function updateProfile(patch: Partial<InternProfile>): Promise<void> {
    const nextName = patch.name ?? profile.value.name
    const next: InternProfile = {
      ...profile.value,
      ...patch,
      id: 'default',
      initials: computeInitials(nextName)
    }
    await db.profile.put(next).catch(() => {})
    profile.value = next
    if (patch.telegramChatId !== undefined && cloudState.value.enabled) {
      syncCloudPreferences().catch(() => {})
    }
  }

  async function refreshCloudAutofillStatus(): Promise<void> {
    if (!isCloudAutofillWebSupported()) {
      cloudState.value = { ...DEFAULT_CLOUD_AUTOFILL_STATE }
      return
    }
    cloudState.value = { ...cloudState.value, loading: true }
    const next = await fetchCloudAutofillStatus(profile.value.portalAccessToken)
    cloudState.value = next
    if (next.configured) {
      const schedPatch: Partial<ScheduleConfig> = {}
      if (next.enabled !== Boolean(schedule.value.cloudAutoFillEnabled)) {
        schedPatch.cloudAutoFillEnabled = next.enabled
      }
      if (
        next.enabled &&
        next.logTemplates.length > 0 &&
        (!schedule.value.logTemplates || schedule.value.logTemplates.length === 0)
      ) {
        schedPatch.logTemplates = [...next.logTemplates]
      }
      if (next.enabled && next.aiParaphraseEnabled !== Boolean(schedule.value.aiParaphraseEnabled)) {
        schedPatch.aiParaphraseEnabled = next.aiParaphraseEnabled
      }
      if (Object.keys(schedPatch).length > 0) {
        const updatedSched: ScheduleConfig = { ...schedule.value, ...schedPatch }
        await db.schedule.put(updatedSched).catch(() => {})
        schedule.value = updatedSched
      }
    }
  }

  async function syncCloudPreferences(): Promise<void> {
    if (!isCloudAutofillWebSupported() || !cloudState.value.enabled) return
    if (!profile.value.portalAccessToken) return
    const res = await mutateCloudAutofill('sync', {
      accessToken: profile.value.portalAccessToken,
      telegramChatId: profile.value.telegramChatId,
      workDays: schedule.value.workDays,
      timezone: schedule.value.timezone,
      autoFillTime: schedule.value.autoFillTime || '23:00',
      holidayOverrideDate: todayRecord.value.isHolidayOverride ? todayKey.value : '',
      logTemplates: schedule.value.logTemplates ?? [],
      aiParaphraseEnabled: Boolean(schedule.value.aiParaphraseEnabled)
    })
    if (res.ok) {
      cloudState.value = {
        ...cloudState.value,
        autoFillTime: res.autoFillTime || cloudState.value.autoFillTime,
        hasGeminiKey: res.hasGeminiKey ?? cloudState.value.hasGeminiKey,
        aiParaphraseEnabled: res.aiParaphraseEnabled ?? cloudState.value.aiParaphraseEnabled,
        logTemplates: res.logTemplates ?? cloudState.value.logTemplates
      }
    }
  }

  async function toggleCloudAutofill(
    nextEnabled?: boolean,
    options?: {
      consentAccepted?: boolean
      refreshCookie?: string | null
      geminiApiKey?: string | null
      aiParaphraseEnabled?: boolean
      logTemplates?: readonly DailyLogTemplate[]
    }
  ): Promise<{ ok: boolean; message: string }> {
    const targetEnabled = nextEnabled ?? !cloudState.value.enabled
    cloudState.value = { ...cloudState.value, loading: true, lastError: '' }
    const res = await mutateCloudAutofill(targetEnabled ? 'enable' : 'disable', {
      accessToken: profile.value.portalAccessToken,
      consentAccepted: targetEnabled ? Boolean(options?.consentAccepted) : undefined,
      refreshCookie: options?.refreshCookie,
      geminiApiKey: options?.geminiApiKey,
      aiParaphraseEnabled:
        options?.aiParaphraseEnabled !== undefined
          ? options.aiParaphraseEnabled
          : Boolean(schedule.value.aiParaphraseEnabled),
      logTemplates:
        options?.logTemplates !== undefined
          ? options.logTemplates
          : (schedule.value.logTemplates ?? []),
      telegramChatId: profile.value.telegramChatId,
      workDays: schedule.value.workDays,
      timezone: schedule.value.timezone,
      autoFillTime: schedule.value.autoFillTime || '23:00',
      holidayOverrideDate: todayRecord.value.isHolidayOverride ? todayKey.value : ''
    })

    cloudState.value = {
      ...cloudState.value,
      configured: res.configured,
      loading: false,
      enabled: res.ok ? res.enabled : cloudState.value.enabled,
      hasRefreshCookie: res.ok
        ? Boolean(res.hasRefreshCookie)
        : cloudState.value.hasRefreshCookie,
      hasGeminiKey: res.ok ? Boolean(res.hasGeminiKey) : cloudState.value.hasGeminiKey,
      aiParaphraseEnabled: res.ok
        ? Boolean(res.aiParaphraseEnabled)
        : cloudState.value.aiParaphraseEnabled,
      logTemplates: res.ok && res.logTemplates ? res.logTemplates : cloudState.value.logTemplates,
      autoFillTime: res.ok && res.autoFillTime ? res.autoFillTime : cloudState.value.autoFillTime,
      lastStatus: res.lastStatus ?? cloudState.value.lastStatus,
      lastRunDate: res.lastRunDate ?? cloudState.value.lastRunDate,
      lastError: res.ok ? '' : res.message,
      message: res.ok ? res.message : ''
    }

    if (res.ok) {
      const updatedSched: ScheduleConfig = {
        ...schedule.value,
        cloudAutoFillEnabled: res.enabled,
        ...(options?.aiParaphraseEnabled !== undefined
          ? { aiParaphraseEnabled: options.aiParaphraseEnabled }
          : {}),
        ...(options?.logTemplates !== undefined ? { logTemplates: [...options.logTemplates] } : {})
      }
      await db.schedule.put(updatedSched).catch(() => {})
      schedule.value = updatedSched
    }

    return { ok: res.ok, message: res.message }
  }

  async function testParaphraseDraft(options?: {
    geminiApiKey?: string
    draft?: {
      activity_log: string
      lesson_learned: string
      obstacles: string
    }
  }) {
    return testCloudParaphrase({
      accessToken: profile.value.portalAccessToken,
      geminiApiKey: options?.geminiApiKey,
      draft: options?.draft
    })
  }

  async function syncPortalStatus(options?: {
    includeHistory?: boolean
  }): Promise<MonevStatusCheckResult> {
    if (isSyncingPortal.value) {
      return {
        outcome: 'unavailable',
        note: 'Sinkronisasi sedang berjalan...',
        checkedAt: new Date().toISOString()
      }
    }

    isSyncingPortal.value = true
    try {
      const wasFilledBefore = todayRecord.value.status === 'terisi'
      const result = await checkMonevTodayStatus(
        profile.value.portalAccessToken,
        3,
        options
      )

      const profilePatchFromApi: Partial<InternProfile> = result.userProfile
        ? {
            portalUserId: result.userProfile.portalUserId,
            name: result.userProfile.name,
            initials: result.userProfile.initials,
            role: result.userProfile.role,
            company: result.userProfile.company,
            batch: result.userProfile.batch,
            photoUrl:
              result.userProfile.photoUrl || profile.value.photoUrl
          }
        : {}

      if (result.userProfile?.offDays && result.userProfile.offDays.length > 0) {
        const syncedWorkDays = mapOffDaysToWorkDays(result.userProfile.offDays)
        const currentSorted = [...schedule.value.workDays].sort().join(',')
        if (syncedWorkDays.join(',') !== currentSorted) {
          await updateSchedule({ workDays: syncedWorkDays })
        }
      }

      if (result.historyRecords) {
        await replaceSyncedHistory(result.historyRecords)
      }

      const nativeAutoFilledToday =
        result.lastAutoSubmittedDate === todayKey.value &&
        schedule.value.lastAutoFilledDate !== todayKey.value

      if (result.outcome === 'filled') {
        await updateProfile({
          ...profilePatchFromApi,
          portalSyncState: 'connected',
          sessionLastVerifiedAt: result.checkedAt,
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note,
          portalAccessToken: result.accessToken ?? profile.value.portalAccessToken
        })
        if (nativeAutoFilledToday) {
          await updateSchedule({ lastAutoFilledDate: todayKey.value })
        }
        if (todayRecord.value.status !== 'terisi') {
          await upsertRecord({
            ...todayRecord.value,
            date: todayKey.value,
            status: 'terisi',
            filledAt: result.checkedAt,
            isAutoFilled: nativeAutoFilledToday || todayRecord.value.isAutoFilled,
            isHolidayOverride: false
          })
        }
        const autoTime = schedule.value.autoFillTime || '23:00'
        if (!wasFilledBefore) {
          await syncAlarmsToDevice()
          await addNotification({
            title: nativeAutoFilledToday
              ? `Auto-Isi Monev ${autoTime} Berhasil`
              : 'Auto-Sync: Monev Hari Ini Terisi',
            body: nativeAutoFilledToday
              ? `Monev hari ini diisi otomatis mengikuti catatan kegiatan ${result.lastAutoCopiedFromDate || 'kemarin'}.`
              : 'Terbaca otomatis dari portal MagangHub. Pengingat ulang dibatalkan.',
            type: nativeAutoFilledToday ? 'auto_fill' : 'info'
          })
        }
      } else if (result.outcome === 'off_day') {
        await updateProfile({
          ...profilePatchFromApi,
          portalSyncState: 'connected',
          sessionLastVerifiedAt: result.checkedAt,
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note,
          portalAccessToken: result.accessToken ?? profile.value.portalAccessToken
        })
        await upsertRecord({
          ...todayRecord.value,
          date: todayKey.value,
          status: 'libur',
          filledAt: null,
          holidayName: todayRecord.value.holidayName || 'Hari Libur',
          isHolidayOverride: true
        })
        await syncAlarmsToDevice()
      } else if (result.outcome === 'unfilled') {
        await updateProfile({
          ...profilePatchFromApi,
          portalSyncState: 'connected',
          sessionLastVerifiedAt: result.checkedAt,
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note,
          portalAccessToken: result.accessToken ?? profile.value.portalAccessToken
        })
        if (todayRecord.value.status === 'terisi') {
          await upsertRecord({
            date: todayKey.value,
            status: 'belum',
            filledAt: null,
            isHolidayOverride: false
          })
          await syncAlarmsToDevice()
        }
      } else if (result.outcome === 'session_expired') {
        await updateProfile({
          portalSyncState: 'session_expired',
          sessionLastVerifiedAt: null,
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note,
          portalAccessToken: ''
        })
      } else if (result.outcome === 'disconnected') {
        await updateProfile({
          portalSyncState: 'disconnected',
          sessionLastVerifiedAt: null,
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note
        })
      } else {
        await updateProfile({
          portalSyncState: 'unavailable',
          lastPortalSyncAt: result.checkedAt,
          lastPortalSyncNote: result.note
        })
      }

      return result
    } finally {
      isSyncingPortal.value = false
    }
  }

  async function runAutoFill2300(): Promise<AutoFillMonevResult> {
    const autoTime = schedule.value.autoFillTime || '23:00'
    if (isAutoFilling.value) {
      return {
        outcome: 'unavailable',
        submittedDate: todayKey.value,
        copiedFromDate: '',
        message: `Auto-isi ${autoTime} sedang berjalan...`
      }
    }

    isAutoFilling.value = true
    try {
      const fallbackDraft = findLatestDailyLogPayload(records.value, todayKey.value)
      const templates = (schedule.value.logTemplates ?? []).filter((t) =>
        Boolean(t.activity_log?.trim())
      )
      let nextTemplateIndex: number | undefined
      let selectedDraft: LatestDailyLogDraft | null = null

      if (templates.length > 0) {
        const prevIdx =
          typeof schedule.value.lastTemplateIndex === 'number'
            ? schedule.value.lastTemplateIndex
            : -1
        nextTemplateIndex = prevIdx < 0 ? 0 : (prevIdx + 1) % templates.length
        const picked = templates[nextTemplateIndex]!
        selectedDraft = normalizeDailyLogDraftForSubmit({
          activity_log: picked.activity_log,
          lesson_learned: picked.lesson_learned,
          obstacles: picked.obstacles
        })
      }

      let customDraftToSubmit: LatestDailyLogDraft | undefined = selectedDraft ?? undefined
      const draftForAi = selectedDraft ?? fallbackDraft
      if (
        schedule.value.aiParaphraseEnabled &&
        cloudState.value.configured &&
        cloudState.value.hasGeminiKey &&
        draftForAi
      ) {
        const aiRes = await testCloudParaphrase({
          accessToken: profile.value.portalAccessToken,
          draft: normalizeDailyLogDraftForSubmit(draftForAi)
        })
        if (aiRes.ok && aiRes.draft) {
          customDraftToSubmit = normalizeDailyLogDraftForSubmit(aiRes.draft)
        }
      }

      const res = await autoSubmitMonevFromYesterday({
        accessToken: profile.value.portalAccessToken,
        targetDate: todayKey.value,
        fallbackDraft,
        customDraft: customDraftToSubmit
      })

      if (res.accessToken && res.accessToken !== profile.value.portalAccessToken) {
        await updateProfile({ portalAccessToken: res.accessToken })
      }

      if (res.outcome === 'submitted') {
        await updateSchedule({
          lastAutoFilledDate: todayKey.value,
          ...(nextTemplateIndex !== undefined ? { lastTemplateIndex: nextTemplateIndex } : {})
        })
        await upsertRecord({
          date: todayKey.value,
          status: 'terisi',
          filledAt: new Date().toISOString(),
          approvalStatus: 'SUBMITTED',
          activityLog:
            res.activityLog ?? customDraftToSubmit?.activity_log ?? fallbackDraft?.activity_log ?? '',
          lessonLearned:
            customDraftToSubmit?.lesson_learned ?? fallbackDraft?.lesson_learned ?? '',
          obstacles: customDraftToSubmit?.obstacles ?? fallbackDraft?.obstacles ?? '',
          isAutoFilled: true,
          isHolidayOverride: false
        })
        await syncAlarmsToDevice()

        const title = `Auto-Isi Monev ${autoTime} Berhasil`
        const body = res.copiedFromDate
          ? `Monev hari ini otomatis terisi mengikuti kegiatan tanggal ${res.copiedFromDate}.`
          : 'Monev hari ini otomatis terisi mengikuti kegiatan sebelumnya.'

        await triggerImmediateAlert(title, body)
        await addNotification({ title, body, type: 'auto_fill' })
        await syncPortalStatus()
      } else if (res.outcome === 'already_filled') {
        await updateSchedule({ lastAutoFilledDate: todayKey.value })
        await syncPortalStatus()
      } else if (res.outcome === 'session_expired') {
        await updateProfile({
          portalSyncState: 'session_expired',
          sessionLastVerifiedAt: null,
          lastPortalSyncNote: res.message,
          portalAccessToken: ''
        })
        await addNotification({
          title: `Auto-Isi Monev ${autoTime} Gagal (Sesi Habis)`,
          body: 'Silakan login ulang ke MagangHub agar auto-isi aktif kembali.',
          type: 'session_expired'
        })
      } else if (res.outcome === 'no_previous_log') {
        await addNotification({
          title: `Auto-Isi Monev ${autoTime} Dilewati`,
          body: res.message,
          type: 'auto_fill'
        })
      }

      return res
    } finally {
      isAutoFilling.value = false
    }
  }

  async function submitCustomMonevToday(
    draft: LatestDailyLogDraft
  ): Promise<AutoFillMonevResult> {
    if (isAutoFilling.value) {
      return {
        outcome: 'unavailable',
        submittedDate: todayKey.value,
        copiedFromDate: '',
        message: 'Pengiriman Monev sedang berjalan...'
      }
    }

    isAutoFilling.value = true
    try {
      const ready = normalizeDailyLogDraftForSubmit(draft)
      const res = await autoSubmitMonevFromYesterday({
        accessToken: profile.value.portalAccessToken,
        targetDate: todayKey.value,
        customDraft: ready
      })

      if (res.accessToken && res.accessToken !== profile.value.portalAccessToken) {
        await updateProfile({ portalAccessToken: res.accessToken })
      }

      if (res.outcome === 'submitted') {
        await upsertRecord({
          date: todayKey.value,
          status: 'terisi',
          filledAt: new Date().toISOString(),
          approvalStatus: 'SUBMITTED',
          activityLog: res.activityLog ?? ready.activity_log,
          lessonLearned: ready.lesson_learned,
          obstacles: ready.obstacles,
          isAutoFilled: false,
          isHolidayOverride: false
        })
        await syncAlarmsToDevice()
        await addNotification({
          title: 'Isi Cepat Monev Berhasil',
          body: 'Laporan Monev harian berhasil dikirim ke portal MagangHub.',
          type: 'info'
        })
        await syncPortalStatus({ includeHistory: false })
      } else if (res.outcome === 'already_filled') {
        await syncPortalStatus({ includeHistory: false })
      } else if (res.outcome === 'session_expired') {
        await updateProfile({
          portalSyncState: 'session_expired',
          sessionLastVerifiedAt: null,
          lastPortalSyncNote: res.message,
          portalAccessToken: ''
        })
      }

      return res
    } finally {
      isAutoFilling.value = false
    }
  }

  async function openPortalForLogin(
    onSyncComplete?: (res: MonevStatusCheckResult) => void
  ): Promise<void> {
    await openMonevPortalInApp({
      portalUrl: profile.value.portalUrl,
      autoCloseOnLogin: true,
      onDashboardVerify: async () => {
        const res = await syncPortalStatus()
        const ok =
          res.outcome === 'filled' ||
          res.outcome === 'unfilled' ||
          res.outcome === 'off_day'
        if (ok) onSyncComplete?.(res)
        return ok
      },
      onAfterClose: async () => {
        const res = await syncPortalStatus()
        onSyncComplete?.(res)
      }
    })
  }

  async function openPortalAndSync(
    onSyncComplete?: (res: MonevStatusCheckResult) => void
  ): Promise<void> {
    await openMonevPortalInApp({
      portalUrl: profile.value.portalUrl,
      autoCloseOnLogin: false,
      onAfterClose: async () => {
        const res = await syncPortalStatus()
        onSyncComplete?.(res)
      }
    })
  }

  async function connectWithAccessToken(
    token: string
  ): Promise<MonevStatusCheckResult> {
    await updateProfile({ portalAccessToken: token.trim() })
    const res = await syncPortalStatus()
    if (isCloudAutofillWebSupported() && res.outcome !== 'session_expired') {
      await refreshCloudAutofillStatus().catch(() => {})
      if (cloudState.value.enabled) {
        syncCloudPreferences().catch(() => {})
      }
    }
    return res
  }

  async function disconnectPortal(): Promise<void> {
    if (isCloudAutofillWebSupported() && profile.value.portalAccessToken) {
      await mutateCloudAutofill('disable', {
        accessToken: profile.value.portalAccessToken
      }).catch(() => {})
      cloudState.value = {
        ...cloudState.value,
        enabled: false,
        hasRefreshCookie: false,
        lastStatus: '',
        lastRunDate: '',
        lastError: '',
        message: ''
      }
    }
    await clearPortalSessionCookie()
    await db.records.clear().catch(() => {})
    records.value = []
    await updateProfile({
      ...DEFAULT_PROFILE,
      telegramBotToken: profile.value.telegramBotToken,
      telegramChatId: profile.value.telegramChatId,
      lastPortalSyncNote: 'Sesi portal diputuskan. Silakan login kembali.'
    })
  }

  async function updateSchedule(patch: Partial<ScheduleConfig>): Promise<void> {
    const next: ScheduleConfig = {
      ...schedule.value,
      ...patch,
      id: 'default'
    }
    await db.schedule.put(next).catch(() => {})
    schedule.value = next

    if (patch.monevCheckTime || patch.timezone) {
      const updatedAlarms = alarms.value.map((alarm) => {
        if (alarm.kind === 'primary' && patch.monevCheckTime) {
          return {
            ...syncAlarmRuleDisplay(alarm, patch.monevCheckTime, next.timezone),
            lastTriggeredDate:
              alarm.time !== patch.monevCheckTime
                ? undefined
                : alarm.lastTriggeredDate
          }
        }
        if (patch.timezone) {
          return syncAlarmRuleDisplay(alarm, alarm.time, next.timezone)
        }
        return alarm
      })
      await db.alarms.bulkPut(updatedAlarms).catch(() => {})
      alarms.value = updatedAlarms
    }

    await syncAlarmsToDevice()
    if (cloudState.value.enabled && (patch.workDays || patch.timezone || patch.autoFillTime)) {
      syncCloudPreferences().catch(() => {})
    }
  }

  async function replaceSyncedHistory(synced: MonevRecord[]): Promise<void> {
    const todayRec = records.value.find((r) => r.date === todayKey.value)
    const map = new Map<string, MonevRecord>()
    for (const item of synced) {
      map.set(item.date, item)
    }
    if (todayRec?.isHolidayOverride && !map.has(todayKey.value)) {
      map.set(todayKey.value, todayRec)
    } else if (todayRec?.isAutoFilled && map.has(todayKey.value)) {
      const existing = map.get(todayKey.value)!
      map.set(todayKey.value, { ...existing, isAutoFilled: true })
    }
    const merged = Array.from(map.values()).sort((a, b) =>
      b.date.localeCompare(a.date)
    )
    await db.records.clear().catch(() => {})
    if (merged.length > 0) {
      await db.records.bulkPut(merged).catch(() => {})
    }
    records.value = merged
  }

  async function upsertRecord(record: MonevRecord): Promise<void> {
    await db.records.put(record).catch(() => {})
    const exists = records.value.some((r) => r.date === record.date)
    if (exists) {
      records.value = records.value.map((r) =>
        r.date === record.date ? record : r
      )
    } else {
      records.value = [record, ...records.value].sort((a, b) =>
        b.date.localeCompare(a.date)
      )
    }
  }

  async function toggleHolidayToday(): Promise<void> {
    const current = todayRecord.value
    const nextHoliday = !current.isHolidayOverride
    const next: MonevRecord = {
      date: todayKey.value,
      status: nextHoliday ? 'libur' : 'belum',
      filledAt: null,
      holidayName: nextHoliday ? 'Libur Manual' : undefined,
      isHolidayOverride: nextHoliday
    }
    await upsertRecord(next)
    await syncAlarmsToDevice()
    if (cloudState.value.enabled) {
      syncCloudPreferences().catch(() => {})
    }
  }

  async function addNotification(
    payload: Omit<NotificationLog, 'id' | 'createdAt' | 'read'>
  ): Promise<void> {
    const entry: NotificationLog = {
      ...payload,
      createdAt: new Date().toISOString(),
      read: false
    }
    const id = await db.notifications.add(entry).catch(() => Date.now())
    notifications.value = [{ ...entry, id }, ...notifications.value].slice(0, 50)
  }

  async function markAllNotificationsRead(): Promise<void> {
    await db.notifications.toCollection().modify({ read: true }).catch(() => {})
    notifications.value = notifications.value.map((n) => ({ ...n, read: true }))
  }

  async function triggerTestReminder(): Promise<{
    title: string
    body: string
    telegramResult?: { ok: boolean; error?: string }
  }> {
    const primary = alarms.value.find((a) => a.kind === 'primary')
    const title =
      primary?.customTitle ||
      `Pengingat Absen Monev (${schedule.value.monevCheckTime} ${schedule.value.timezone})`
    const body =
      primary?.customMessage ||
      'Jangan lupa isi monev MagangHub hari ini! Buka portal Kemnaker sekarang.'

    await triggerImmediateAlert(
      title,
      body,
      primary?.soundType || 'voice',
      primary?.vibrate !== false
    )
    await addNotification({ title, body, type: 'alarm' })

    if (profile.value.telegramBotToken && profile.value.telegramChatId) {
      const telegramResult = await sendTelegramReminder(
        profile.value.telegramBotToken,
        profile.value.telegramChatId,
        `⏰ <b>${title}</b>\n${body}\nPortal: ${profile.value.portalUrl}`
      )
      return { title, body, telegramResult }
    }
    return { title, body }
  }

  return {
    isLoading: readonly(isLoading),
    isSyncingPortal: readonly(isSyncingPortal),
    isAutoFilling: readonly(isAutoFilling),
    profile: readonly(profile),
    schedule: readonly(schedule),
    alarms: readonly(alarms),
    records: readonly(records),
    notifications: readonly(notifications),
    cloudState: readonly(cloudState),
    todayKey,
    todayRecord,
    latestLogDraft,
    nationalHolidayToday,
    isTodayWorkday,
    activeAlarmsCount,
    unreadNotificationsCount,
    isAuthenticated,
    isSessionExpired,
    isCatchUpNeeded,
    complianceStats,
    initStore,
    toggleAlarm,
    updateAlarmTime,
    updateAlarmRule,
    resetAlarmRule,
    markAlarmTriggeredToday,
    updateProfile,
    syncPortalStatus,
    runAutoFill2300,
    submitCustomMonevToday,
    openPortalForLogin,
    openPortalAndSync,
    connectWithAccessToken,
    disconnectPortal,
    updateSchedule,
    refreshCloudAutofillStatus,
    toggleCloudAutofill,
    testParaphraseDraft,
    toggleHolidayToday,
    addNotification,
    markAllNotificationsRead,
    triggerTestReminder
  }
}
