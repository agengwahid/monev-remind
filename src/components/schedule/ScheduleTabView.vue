<script setup lang="ts">
import { computed, onMounted, onUnmounted, shallowRef, watch } from 'vue'
import { CURRENT_APP_VERSION } from '@/constants/appVersion'
import {
  isNativePlatform,
  registerAppResumeListener
} from '@/services/capacitorBridge'
import {
  checkDeviceAlarmPermissions,
  openDeviceAlarmPermissionSettings,
  type DeviceAlarmPermissions,
  type LatestDailyLogDraft
} from '@/services/monevPortalService'
import type {
  AlarmRule,
  CloudAutofillState,
  DailyLogTemplate,
  InternProfile,
  ScheduleConfig,
  TimezoneLabel
} from '@/types/app'

interface ParaphraseDraftPayload {
  activity_log: string
  lesson_learned: string
  obstacles: string
}

interface Props {
  schedule: ScheduleConfig
  alarms: ReadonlyArray<AlarmRule>
  profile: InternProfile
  cloudState?: CloudAutofillState
  latestLogDraft?: LatestDailyLogDraft | null
  testParaphraseFn?: (options?: {
    geminiApiKey?: string
    draft?: ParaphraseDraftPayload
  }) => Promise<{
    ok: boolean
    paraphrased: boolean
    draft?: ParaphraseDraftPayload
    message: string
  }>
  isHolidayToday: boolean
  nationalHolidayName: string | null
}

interface Emits {
  updateSchedule: [patch: Partial<ScheduleConfig>]
  toggleAlarm: [alarmId: string]
  updateAlarmTime: [alarmId: string, time: string]
  customizeAlarm: [alarm: AlarmRule]
  toggleHolidayToday: []
  testAlarm: []
  updateProfile: [patch: Partial<InternProfile>]
  toggleCloudAutofill: [
    payload: {
      enabled: boolean
      consentAccepted?: boolean
      refreshCookie?: string | null
      geminiApiKey?: string | null
      aiParaphraseEnabled?: boolean
      logTemplates?: readonly DailyLogTemplate[]
    }
  ]
  checkUpdate: []
}

const props = defineProps<Props>()
const emit = defineEmits<Emits>()

const dayLabels = [
  { id: 1, short: 'Sen' },
  { id: 2, short: 'Sel' },
  { id: 3, short: 'Rab' },
  { id: 4, short: 'Kam' },
  { id: 5, short: 'Jum' },
  { id: 6, short: 'Sab' },
  { id: 7, short: 'Min' }
] as const

const timezones: TimezoneLabel[] = ['WIB', 'WITA', 'WIT']

const monevCheckTime = shallowRef(props.schedule.monevCheckTime)
const autoFillTime = shallowRef(props.schedule.autoFillTime || '23:00')
const botToken = shallowRef(props.profile.telegramBotToken)
const chatId = shallowRef(props.profile.telegramChatId)
const telegramSavedMsg = shallowRef('')
const cloudConsentAccepted = shallowRef(false)
const refreshCookieInput = shallowRef('')
const showRefreshCookieHelp = shallowRef(false)

// Bank Template & AI Paraphrase state
const MAX_TEMPLATES = 10
const savedTemplates = computed<readonly DailyLogTemplate[]>(
  () => props.schedule.logTemplates ?? []
)
const isTemplateEditorOpen = shallowRef(false)
const editingTemplateId = shallowRef<string | null>(null)
const tplActivity = shallowRef('')
const tplLesson = shallowRef('')
const tplObstacles = shallowRef('')
const geminiKeyInput = shallowRef('')
const showGeminiKeyHelp = shallowRef(false)
const isTestingParaphrase = shallowRef(false)
const paraphraseTestError = shallowRef('')
const paraphrasePreview = shallowRef<ParaphraseDraftPayload | null>(null)
const isNative = isNativePlatform()
const devicePerms = shallowRef<DeviceAlarmPermissions>({
  canScheduleExactAlarms: true,
  ignoringBatteryOptimizations: true
})

let cleanupResume: (() => void) | null = null

async function refreshDevicePerms() {
  if (!isNative) return
  devicePerms.value = await checkDeviceAlarmPermissions()
}

onMounted(() => {
  refreshDevicePerms().catch(() => {})
  cleanupResume = registerAppResumeListener(() => {
    refreshDevicePerms().catch(() => {})
  })
})

onUnmounted(() => {
  if (cleanupResume) cleanupResume()
})

watch(
  () => props.schedule.monevCheckTime,
  (val) => {
    monevCheckTime.value = val
  }
)

watch(
  () => props.schedule.autoFillTime,
  (val) => {
    if (val) autoFillTime.value = val
  }
)

function toggleWorkDay(dayId: number) {
  const exists = props.schedule.workDays.includes(dayId)
  const next = exists
    ? props.schedule.workDays.filter((d) => d !== dayId)
    : [...props.schedule.workDays, dayId].sort((a, b) => a - b)
  if (next.length === 0) return
  emit('updateSchedule', { workDays: next })
}

function saveMonevCheckTime() {
  if (!/^\d{2}:\d{2}$/.test(monevCheckTime.value)) return
  if (monevCheckTime.value === props.schedule.monevCheckTime) return
  emit('updateSchedule', { monevCheckTime: monevCheckTime.value })
}

function saveAutoFillTime() {
  if (!/^\d{2}:\d{2}$/.test(autoFillTime.value)) return
  if (autoFillTime.value === props.schedule.autoFillTime) return
  emit('updateSchedule', { autoFillTime: autoFillTime.value })
}

function handleAlarmTimeInput(
  alarmId: string,
  currentTime: string,
  event: Event
) {
  const nextTime = (event.target as HTMLInputElement).value
  if (!/^\d{2}:\d{2}$/.test(nextTime) || nextTime === currentTime) return
  emit('updateAlarmTime', alarmId, nextTime)
}

function saveTelegramConfig() {
  emit('updateProfile', {
    telegramBotToken: botToken.value.trim(),
    telegramChatId: chatId.value.trim()
  })
  telegramSavedMsg.value = 'Konfigurasi Telegram tersimpan lokal di perangkat.'
  setTimeout(() => {
    telegramSavedMsg.value = ''
  }, 3000)
}

function formatCloudStatusLabel(status?: string): string {
  switch (status) {
    case 'submitted':
      return 'Berhasil diisi otomatis'
    case 'already_filled':
      return 'Sudah terisi sebelumnya'
    case 'off_day':
      return 'Hari libur / tidak ada jadwal'
    case 'session_expired':
      return 'Sesi habis — silakan login ulang'
    case 'error':
      return 'Gagal dijalankan'
    default:
      return status || 'Menunggu jadwal'
  }
}

function handleCloudToggleClick() {
  const currentlyEnabled = Boolean(props.cloudState?.enabled)
  if (currentlyEnabled) {
    emit('toggleCloudAutofill', { enabled: false })
    refreshCookieInput.value = ''
    return
  }
  if (!cloudConsentAccepted.value) return
  emit('toggleCloudAutofill', {
    enabled: true,
    consentAccepted: true,
    refreshCookie: refreshCookieInput.value.trim() || undefined
  })
  refreshCookieInput.value = ''
}

function handleSaveRefreshCookie() {
  if (!refreshCookieInput.value.trim()) return
  emit('toggleCloudAutofill', {
    enabled: true,
    consentAccepted: true,
    refreshCookie: refreshCookieInput.value.trim()
  })
  refreshCookieInput.value = ''
}

function handleClearRefreshCookie() {
  emit('toggleCloudAutofill', {
    enabled: true,
    consentAccepted: true,
    refreshCookie: null
  })
}

function openNewTemplateEditor() {
  if (savedTemplates.value.length >= MAX_TEMPLATES) return
  editingTemplateId.value = null
  tplActivity.value = ''
  tplLesson.value = ''
  tplObstacles.value = ''
  isTemplateEditorOpen.value = true
}

function openEditTemplateEditor(tpl: DailyLogTemplate) {
  editingTemplateId.value = tpl.id
  tplActivity.value = tpl.activity_log
  tplLesson.value = tpl.lesson_learned
  tplObstacles.value = tpl.obstacles
  isTemplateEditorOpen.value = true
}

function fillTemplateFromLatestLog() {
  if (!props.latestLogDraft) return
  tplActivity.value = props.latestLogDraft.activity_log || ''
  tplLesson.value = props.latestLogDraft.lesson_learned || ''
  tplObstacles.value = props.latestLogDraft.obstacles || ''
}

function saveTemplateItem() {
  const activity = tplActivity.value.replace(/\s+/g, ' ').trim()
  if (!activity) return
  const lesson = tplLesson.value.replace(/\s+/g, ' ').trim()
  const obstacles = tplObstacles.value.replace(/\s+/g, ' ').trim()

  const list = [...savedTemplates.value]
  if (editingTemplateId.value) {
    const idx = list.findIndex((t) => t.id === editingTemplateId.value)
    if (idx >= 0) {
      list[idx] = {
        id: editingTemplateId.value,
        activity_log: activity,
        lesson_learned: lesson,
        obstacles
      }
    }
  } else if (list.length < MAX_TEMPLATES) {
    list.push({
      id: `tpl-${Date.now().toString(36)}`,
      activity_log: activity,
      lesson_learned: lesson,
      obstacles
    })
  }

  emit('updateSchedule', { logTemplates: list })
  isTemplateEditorOpen.value = false
  editingTemplateId.value = null
}

function deleteTemplateItem(id: string) {
  const next = savedTemplates.value.filter((t) => t.id !== id)
  emit('updateSchedule', { logTemplates: next })
}

function toggleAiParaphrase() {
  const next = !props.schedule.aiParaphraseEnabled
  emit('updateSchedule', { aiParaphraseEnabled: next })
}

function handleSaveGeminiKey() {
  const key = geminiKeyInput.value.trim()
  if (!key) return
  emit('toggleCloudAutofill', {
    enabled: true,
    consentAccepted: true,
    geminiApiKey: key,
    aiParaphraseEnabled: true
  })
  geminiKeyInput.value = ''
}

function handleClearGeminiKey() {
  emit('toggleCloudAutofill', {
    enabled: true,
    consentAccepted: true,
    geminiApiKey: null,
    aiParaphraseEnabled: false
  })
  paraphrasePreview.value = null
}

async function handleTestParaphrase() {
  if (!props.testParaphraseFn || isTestingParaphrase.value) return
  isTestingParaphrase.value = true
  paraphraseTestError.value = ''
  paraphrasePreview.value = null
  try {
    const firstTpl = savedTemplates.value[0]
    const sampleDraft: ParaphraseDraftPayload | undefined = firstTpl
      ? {
          activity_log: firstTpl.activity_log,
          lesson_learned: firstTpl.lesson_learned,
          obstacles: firstTpl.obstacles
        }
      : props.latestLogDraft
        ? {
            activity_log: props.latestLogDraft.activity_log,
            lesson_learned: props.latestLogDraft.lesson_learned,
            obstacles: props.latestLogDraft.obstacles
          }
        : undefined

    const res = await props.testParaphraseFn({
      geminiApiKey: geminiKeyInput.value.trim() || undefined,
      draft: sampleDraft
    })
    if (!res.ok) {
      paraphraseTestError.value = res.message
    } else if (res.draft) {
      paraphrasePreview.value = res.draft
    }
  } finally {
    isTestingParaphrase.value = false
  }
}
</script>

<template>
  <div class="flex flex-col w-full px-margin space-y-space-md">
    <!-- Mode Libur & Hari Kerja (FR-06) -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-3">
        <div>
          <h2 class="font-title-md text-title-md text-on-surface">
            Hari Kerja &amp; Mode Libur
          </h2>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-0.5">
            Alarm hanya aktif di hari kerja dan otomatis dijeda saat libur/cuti.
          </p>
        </div>
        <button
          type="button"
          class="px-3 py-1.5 rounded-full font-label-md text-label-md transition-colors flex-shrink-0"
          :class="
            isHolidayToday
              ? 'bg-secondary text-on-secondary'
              : 'bg-surface-container text-on-surface hover:bg-surface-container-high'
          "
          @click="emit('toggleHolidayToday')"
        >
          {{ isHolidayToday ? 'Libur Aktif' : 'Libur Hari Ini' }}
        </button>
      </div>

      <div
        v-if="nationalHolidayName"
        class="bg-secondary-fixed/40 text-on-secondary-fixed rounded-lg p-2.5 flex items-center gap-2 font-label-md text-label-md"
      >
        <span class="material-symbols-outlined text-[18px]">celebration</span>
        <span>Libur Nasional Terdeteksi: {{ nationalHolidayName }}</span>
      </div>

      <div>
        <span class="block font-label-md text-label-md text-on-surface-variant mb-2">
          Hari Kerja Aktif
        </span>
        <div class="grid grid-cols-7 gap-1.5">
          <button
            v-for="day in dayLabels"
            :key="day.id"
            type="button"
            class="py-2 rounded-lg font-label-md text-label-md transition-colors"
            :class="
              schedule.workDays.includes(day.id)
                ? 'bg-primary text-on-primary shadow-xs'
                : 'bg-surface-container-low text-on-surface-variant'
            "
            @click="toggleWorkDay(day.id)"
          >
            {{ day.short }}
          </button>
        </div>
      </div>

      <div class="flex items-center justify-between bg-surface-container-low rounded-lg p-2.5">
        <div>
          <p class="font-label-md text-label-md text-on-surface font-semibold">
            Sinkron Kalender Libur Nasional RI
          </p>
          <p class="font-body-sm text-body-sm text-on-surface-variant">
            Database tanggal merah 2025–2027 tersimpan offline
          </p>
        </div>
        <button
          type="button"
          role="switch"
          :aria-checked="schedule.syncNationalHolidays"
          class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors"
          :class="schedule.syncNationalHolidays ? 'bg-secondary' : 'bg-outline-variant'"
          @click="
            emit('updateSchedule', {
              syncNationalHolidays: !schedule.syncNationalHolidays
            })
          "
        >
          <span
            class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow transition mt-0.5 ml-0.5"
            :class="schedule.syncNationalHolidays ? 'translate-x-5' : 'translate-x-0'"
          />
        </button>
      </div>
    </div>

    <!-- Auto-Isi Monev Otomatis -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-3">
        <div>
          <h3 class="font-title-md text-title-md text-on-surface">
            Auto-Isi Monev Pukul {{ schedule.autoFillTime || '23:00' }}
          </h3>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-0.5">
            Jika hingga pukul {{ schedule.autoFillTime || '23:00' }} {{ schedule.timezone }} hari kerja Monev belum diisi, aplikasi otomatis mengirim log harian menyalin kegiatan kemarin.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          :aria-checked="schedule.autoFillAt2300"
          class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors"
          :class="schedule.autoFillAt2300 ? 'bg-secondary' : 'bg-outline-variant'"
          @click="
            emit('updateSchedule', {
              autoFillAt2300: !schedule.autoFillAt2300
            })
          "
        >
          <span
            class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow transition mt-0.5 ml-0.5"
            :class="schedule.autoFillAt2300 ? 'translate-x-5' : 'translate-x-0'"
          />
        </button>
      </div>

      <div class="grid grid-cols-2 gap-2.5 items-center">
        <label class="bg-surface-container-low rounded-lg p-2.5 flex flex-col gap-1">
          <span class="font-label-sm text-label-sm text-on-surface-variant">
            Jam Eksekusi Auto-Isi
          </span>
          <input
            v-model="autoFillTime"
            type="time"
            class="bg-transparent font-title-md text-title-md text-on-surface focus:outline-none"
            @input="saveAutoFillTime"
            @change="saveAutoFillTime"
          />
        </label>

        <div class="bg-surface-container-low rounded-lg p-2.5 text-on-surface-variant font-body-sm text-body-sm">
          <span class="block font-label-sm text-label-sm text-on-surface font-semibold">
            Sumber Kegiatan
          </span>
          Menyalin log aktivitas hari kerja terakhir yang terisi.
        </div>
      </div>

      <div
        v-if="
          isNative &&
          (!devicePerms.canScheduleExactAlarms ||
            !devicePerms.ignoringBatteryOptimizations)
        "
        class="rounded-xl bg-error-container/75 text-on-error-container p-3 space-y-2.5"
      >
        <div class="flex items-start gap-2">
          <span class="material-symbols-outlined text-[18px] mt-0.5 flex-shrink-0">
            warning
          </span>
          <div class="font-body-sm text-body-sm">
            <p class="font-semibold">
              Izin Background Android Perlu Diaktifkan
            </p>
            <p class="mt-0.5 opacity-90">
              Agar alarm &amp; Auto-Isi {{ schedule.autoFillTime || '23:00' }} tetap berjalan tepat waktu saat layar terkunci, izinkan akses berikut:
            </p>
          </div>
        </div>
        <div class="flex flex-wrap gap-2">
          <button
            v-if="!devicePerms.canScheduleExactAlarms"
            type="button"
            class="px-3 py-1.5 rounded-lg bg-error text-on-error font-label-sm text-label-sm flex items-center gap-1 active:scale-[0.98] transition-transform"
            @click="openDeviceAlarmPermissionSettings('exact_alarm')"
          >
            <span class="material-symbols-outlined text-[15px]">alarm</span>
            <span>Izinkan Alarm Tepat Waktu</span>
          </button>
          <button
            v-if="!devicePerms.ignoringBatteryOptimizations"
            type="button"
            class="px-3 py-1.5 rounded-lg bg-on-error-container text-error-container font-label-sm text-label-sm flex items-center gap-1 active:scale-[0.98] transition-transform"
            @click="openDeviceAlarmPermissionSettings('battery')"
          >
            <span class="material-symbols-outlined text-[15px]">battery_charging_full</span>
            <span>Matikan Pembatasan Baterai</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Auto-Isi Cloud 23:00 WIB (PWA / iPhone / Laptop Mati) -->
    <div
      v-if="!isNative && cloudState?.configured"
      class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3 border border-secondary/20"
    >
      <div class="flex items-start justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="font-title-md text-title-md text-on-surface">
              Auto-Isi Cloud ({{ schedule.autoFillTime || '23:00' }} {{ schedule.timezone }})
            </h3>
            <span
              class="text-[11px] font-semibold px-2 py-0.5 rounded-full"
              :class="
                cloudState.enabled
                  ? 'bg-secondary/15 text-secondary'
                  : 'bg-surface-container text-on-surface-variant'
              "
            >
              {{ cloudState.enabled ? 'Aktif di Server' : 'Nonaktif' }}
            </span>
            <span
              v-if="cloudState.enabled"
              class="text-[10px] font-semibold px-2 py-0.5 rounded-full"
              :class="
                cloudState.hasRefreshCookie
                  ? 'bg-primary/15 text-primary'
                  : 'bg-surface-container text-on-surface-variant'
              "
            >
              {{ cloudState.hasRefreshCookie ? 'Auto-Refresh > 6 Jam' : 'Sesi 6 Jam' }}
            </span>
          </div>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-1">
            Khusus pengguna PWA / iPhone: server tetap mengisi Monev otomatis mengikuti jam <strong>{{ schedule.autoFillTime || '23:00' }} {{ schedule.timezone }}</strong> meski HP terkunci atau browser ditutup.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          :aria-checked="cloudState.enabled"
          :disabled="cloudState.loading || (!cloudState.enabled && !cloudConsentAccepted)"
          class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          :class="cloudState.enabled ? 'bg-secondary' : 'bg-outline-variant'"
          @click="handleCloudToggleClick"
        >
          <span
            class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow transition mt-0.5 ml-0.5"
            :class="cloudState.enabled ? 'translate-x-5' : 'translate-x-0'"
          />
        </button>
      </div>

      <!-- Opt-in consent checkbox (required before enabling) -->
      <label
        v-if="!cloudState.enabled"
        class="flex items-start gap-2.5 bg-surface-container-low rounded-lg p-2.5 cursor-pointer"
      >
        <input
          v-model="cloudConsentAccepted"
          type="checkbox"
          class="mt-0.5 h-4 w-4 rounded accent-secondary flex-shrink-0"
        />
        <span class="font-body-sm text-[12px] text-on-surface-variant leading-relaxed">
          Saya setuju sesi MagangHub (token &amp; refresh cookie opsional) disimpan terenkripsi <strong>AES-256</strong> di server khusus untuk perpanjangan sesi &amp; Auto-Isi Cloud ({{ schedule.autoFillTime || '23:00' }} {{ schedule.timezone }}), dan saya bisa menghapusnya kapan saja.
        </span>
      </label>

      <!-- Optional Refresh Cookie section for > 6-hour automatic session refresh -->
      <div class="bg-surface-container-low rounded-lg p-2.5 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="font-label-sm text-label-sm text-on-surface font-semibold">
            Perpanjang Sesi &gt; 6 Jam (Opsional)
          </span>
          <button
            type="button"
            class="text-secondary font-label-sm text-[11px] hover:underline"
            @click="showRefreshCookieHelp = !showRefreshCookieHelp"
          >
            {{ showRefreshCookieHelp ? 'Tutup Cara' : 'Cara Ambil Cookie' }}
          </button>
        </div>

        <p
          v-if="showRefreshCookieHelp"
          class="font-body-sm text-[11px] text-on-surface-variant leading-relaxed bg-surface-container-lowest rounded-md p-2"
        >
          Di tab <code>monev.maganghub.kemnaker.go.id</code>, buka DevTools → <strong>Network</strong> → refresh halaman → klik request ke <code>monev-api.maganghub.kemnaker.go.id</code> → salin isi header <strong>Cookie</strong> di bagian <em>Request Headers</em>, lalu tempel di bawah.
        </p>

        <div class="flex gap-2">
          <input
            v-model="refreshCookieInput"
            type="password"
            placeholder="Tempel Refresh Cookie (opsional, untuk auto-refresh)..."
            class="flex-1 min-w-0 bg-surface-container-lowest rounded-lg px-2.5 py-2 font-body-sm text-[12px] text-on-surface placeholder:text-outline focus:outline-none focus:ring-2 focus:ring-secondary/40"
          />
          <button
            v-if="cloudState.enabled"
            type="button"
            class="px-3 py-2 rounded-lg bg-primary text-on-primary font-label-sm text-[11px] flex-shrink-0 disabled:opacity-50"
            :disabled="cloudState.loading || !refreshCookieInput.trim()"
            @click="handleSaveRefreshCookie"
          >
            Simpan
          </button>
        </div>

        <div
          v-if="cloudState.enabled && cloudState.hasRefreshCookie"
          class="flex items-center justify-between gap-2 pt-0.5"
        >
          <span class="font-body-sm text-[11px] text-secondary">
            Refresh Cookie terenkripsi tersimpan di server.
          </span>
          <button
            type="button"
            class="text-error font-label-sm text-[11px] hover:underline"
            :disabled="cloudState.loading"
            @click="handleClearRefreshCookie"
          >
            Hapus Cookie
          </button>
        </div>
      </div>

      <div
        v-if="cloudState.lastRunDate"
        class="bg-surface-container-low rounded-lg p-2.5 font-body-sm text-body-sm text-on-surface-variant"
      >
        <span class="font-semibold text-on-surface">Eksekusi terakhir ({{ cloudState.lastRunDate }}):</span>
        {{ formatCloudStatusLabel(cloudState.lastStatus) }}
      </div>

      <p
        v-if="cloudState.lastError"
        class="font-body-sm text-body-sm text-error bg-error-container/20 rounded-lg p-2.5"
      >
        {{ cloudState.lastError }}
      </p>

      <p class="font-body-sm text-[11px] text-outline leading-relaxed">
        Jam eksekusi Cloud mengikuti pilihan <strong>Jam Eksekusi Auto-Isi</strong> di atas ({{ schedule.autoFillTime || '23:00' }} {{ schedule.timezone }}). Dengan Refresh Cookie, server otomatis memperpanjang sesi &gt; 6 jam saat jadwal berjalan.
      </p>
    </div>

    <!-- Bank Template Rotasi & AI Parafrase Ringan -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="font-title-md text-title-md text-on-surface">
              Bank Template &amp; AI Parafrase
            </h3>
            <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-surface-container text-on-surface-variant">
              {{ savedTemplates.length }}/{{ MAX_TEMPLATES }} Template
            </span>
          </div>
          <p class="font-body-sm text-body-sm text-on-surface-variant mt-0.5">
            Rotasi bergilir dari Bank Template (fallback log kemarin jika kosong), lalu diparafrase tipis oleh Gemini AI jika diaktifkan.
          </p>
        </div>
        <button
          v-if="savedTemplates.length < MAX_TEMPLATES && !isTemplateEditorOpen"
          type="button"
          class="px-3 py-1.5 rounded-full bg-primary text-on-primary font-label-sm text-label-sm flex-shrink-0"
          @click="openNewTemplateEditor"
        >
          + Tambah
        </button>
      </div>

      <!-- Template List -->
      <div v-if="savedTemplates.length > 0" class="space-y-2">
        <div
          v-for="(tpl, idx) in savedTemplates"
          :key="tpl.id"
          class="bg-surface-container-low rounded-lg p-2.5 space-y-1"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="font-label-sm text-label-sm text-secondary font-semibold">
              Template #{{ idx + 1 }}
            </span>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="text-primary font-label-sm text-[11px] hover:underline"
                @click="openEditTemplateEditor(tpl)"
              >
                Edit
              </button>
              <button
                type="button"
                class="text-error font-label-sm text-[11px] hover:underline"
                @click="deleteTemplateItem(tpl.id)"
              >
                Hapus
              </button>
            </div>
          </div>
          <p class="font-body-sm text-[12px] text-on-surface line-clamp-2">
            {{ tpl.activity_log }}
          </p>
          <p v-if="tpl.lesson_learned" class="font-body-sm text-[11px] text-on-surface-variant line-clamp-1">
            Pembelajaran: {{ tpl.lesson_learned }}
          </p>
        </div>
      </div>
      <p
        v-else-if="!isTemplateEditorOpen"
        class="bg-surface-container-low rounded-lg p-2.5 font-body-sm text-[12px] text-on-surface-variant"
      >
        Belum ada template. Saat kosong, Auto-Isi otomatis menyalin log hari kerja terakhir dari Kemnaker.
      </p>

      <!-- Add/Edit Template Editor -->
      <div
        v-if="isTemplateEditorOpen"
        class="bg-surface-container-low rounded-xl p-3 space-y-2.5 border border-outline-variant/40"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="font-label-md text-label-md text-on-surface font-semibold">
            {{ editingTemplateId ? 'Edit Template' : 'Tambah Template Baru' }}
          </span>
          <button
            v-if="latestLogDraft"
            type="button"
            class="text-secondary font-label-sm text-[11px] hover:underline"
            @click="fillTemplateFromLatestLog"
          >
            Salin dari Log Terakhir
          </button>
        </div>

        <label class="block space-y-1">
          <span class="font-label-sm text-[11px] text-on-surface-variant">
            Aktivitas Harian (wajib, disarankan ≥ 100 karakter • {{ tplActivity.trim().length }} kar)
          </span>
          <textarea
            v-model="tplActivity"
            rows="3"
            placeholder="Contoh: Melakukan pengembangan fitur dashboard, sinkronisasi API, dan pengujian fungsional bersama tim..."
            class="w-full bg-surface-container-lowest rounded-lg px-2.5 py-2 font-body-sm text-[12px] text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/40"
          />
        </label>

        <label class="block space-y-1">
          <span class="font-label-sm text-[11px] text-on-surface-variant">
            Ilmu / Pembelajaran (opsional • {{ tplLesson.trim().length }} kar)
          </span>
          <textarea
            v-model="tplLesson"
            rows="2"
            placeholder="Kosongkan untuk memakai teks standar otomatis..."
            class="w-full bg-surface-container-lowest rounded-lg px-2.5 py-2 font-body-sm text-[12px] text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/40"
          />
        </label>

        <label class="block space-y-1">
          <span class="font-label-sm text-[11px] text-on-surface-variant">
            Kendala (opsional • {{ tplObstacles.trim().length }} kar)
          </span>
          <textarea
            v-model="tplObstacles"
            rows="2"
            placeholder="Kosongkan untuk memakai teks standar otomatis..."
            class="w-full bg-surface-container-lowest rounded-lg px-2.5 py-2 font-body-sm text-[12px] text-on-surface focus:outline-none focus:ring-2 focus:ring-secondary/40"
          />
        </label>

        <div class="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg bg-surface-container text-on-surface font-label-sm text-label-sm"
            @click="isTemplateEditorOpen = false"
          >
            Batal
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg bg-secondary text-on-secondary font-label-sm text-label-sm disabled:opacity-50"
            :disabled="!tplActivity.trim()"
            @click="saveTemplateItem"
          >
            Simpan Template
          </button>
        </div>
      </div>

      <!-- AI Paraphrase Section (Gemini per-user encrypted key) -->
      <div
        v-if="!isNative && cloudState?.configured"
        class="bg-surface-container-low rounded-lg p-3 space-y-2.5 border-t border-outline-variant/20"
      >
        <div class="flex items-start justify-between gap-3">
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-label-md text-label-md text-on-surface font-semibold">
                AI Parafrase Ringan (Gemini)
              </span>
              <span
                v-if="cloudState.hasGeminiKey"
                class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-secondary/15 text-secondary"
              >
                Gemini Key Tersimpan
              </span>
            </div>
            <p class="font-body-sm text-[11px] text-on-surface-variant mt-0.5">
              Parafrase tipis agar kalimat harian tetap natural dan tidak identik. Jika Gemini gagal/timeout, sistem otomatis memakai teks asli.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            :aria-checked="Boolean(schedule.aiParaphraseEnabled)"
            class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors"
            :class="schedule.aiParaphraseEnabled ? 'bg-secondary' : 'bg-outline-variant'"
            @click="toggleAiParaphrase"
          >
            <span
              class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow transition mt-0.5 ml-0.5"
              :class="schedule.aiParaphraseEnabled ? 'translate-x-5' : 'translate-x-0'"
            />
          </button>
        </div>

        <div class="flex items-center justify-between gap-2">
          <span class="font-label-sm text-[11px] text-on-surface-variant">
            Gemini API Key (Terenkripsi AES-256 di Server)
          </span>
          <button
            type="button"
            class="text-secondary font-label-sm text-[11px] hover:underline"
            @click="showGeminiKeyHelp = !showGeminiKeyHelp"
          >
            {{ showGeminiKeyHelp ? 'Tutup Cara' : 'Cara Ambil Key Gratis' }}
          </button>
        </div>

        <p
          v-if="showGeminiKeyHelp"
          class="font-body-sm text-[11px] text-on-surface-variant leading-relaxed bg-surface-container-lowest rounded-md p-2"
        >
          Buka <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer" class="text-secondary underline">aistudio.google.com/apikey</a> → klik <strong>Create API Key</strong> (gratis) → salin dan tempel di bawah. Key hanya disimpan terenkripsi di server untuk akun Anda sendiri.
        </p>

        <div class="flex gap-2">
          <input
            v-model="geminiKeyInput"
            type="password"
            placeholder="Tempel Gemini API Key (AIza...)..."
            class="flex-1 min-w-0 bg-surface-container-lowest rounded-lg px-2.5 py-2 font-body-sm text-[12px] text-on-surface placeholder:text-outline focus:outline-none focus:ring-2 focus:ring-secondary/40"
          />
          <button
            type="button"
            class="px-3 py-2 rounded-lg bg-primary text-on-primary font-label-sm text-[11px] flex-shrink-0 disabled:opacity-50"
            :disabled="cloudState.loading || !geminiKeyInput.trim() || !cloudState.enabled"
            @click="handleSaveGeminiKey"
          >
            Simpan
          </button>
        </div>

        <div class="flex items-center justify-between gap-2 flex-wrap pt-0.5">
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg bg-secondary/15 text-secondary font-label-sm text-[11px] disabled:opacity-50"
            :disabled="isTestingParaphrase || (!geminiKeyInput.trim() && !cloudState.hasGeminiKey)"
            @click="handleTestParaphrase"
          >
            {{ isTestingParaphrase ? 'Menguji Gemini...' : 'Tes Parafrase' }}
          </button>
          <button
            v-if="cloudState.hasGeminiKey"
            type="button"
            class="text-error font-label-sm text-[11px] hover:underline"
            :disabled="cloudState.loading"
            @click="handleClearGeminiKey"
          >
            Hapus Gemini Key
          </button>
        </div>

        <p
          v-if="!cloudState.enabled"
          class="font-body-sm text-[11px] text-outline"
        >
          Aktifkan <strong>Auto-Isi Cloud</strong> terlebih dahulu di atas agar Gemini API Key dapat disimpan terenkripsi di server.
        </p>

        <p
          v-if="paraphraseTestError"
          class="font-body-sm text-[11px] text-error bg-error-container/20 rounded-md p-2"
        >
          {{ paraphraseTestError }}
        </p>

        <div
          v-if="paraphrasePreview"
          class="bg-surface-container-lowest rounded-md p-2.5 space-y-1.5 border border-secondary/30"
        >
          <span class="block font-label-sm text-[11px] text-secondary font-semibold">
            Pratinjau Hasil Parafrase Gemini:
          </span>
          <p class="font-body-sm text-[11px] text-on-surface">
            <strong>Aktivitas:</strong> {{ paraphrasePreview.activity_log }}
          </p>
          <p class="font-body-sm text-[11px] text-on-surface-variant">
            <strong>Pembelajaran:</strong> {{ paraphrasePreview.lesson_learned }}
          </p>
          <p class="font-body-sm text-[11px] text-on-surface-variant">
            <strong>Kendala:</strong> {{ paraphrasePreview.obstacles }}
          </p>
        </div>
      </div>
    </div>

    <!-- Jam Pengingat Utama & Zona Waktu (FR-01) -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div>
        <h3 class="font-title-md text-title-md text-on-surface">
          Jadwal Pengingat Utama ({{ schedule.monevCheckTime }} {{ schedule.timezone }})
        </h3>
        <p class="font-body-sm text-body-sm text-on-surface-variant">
          Jika Monev belum diisi sampai pukul {{ schedule.monevCheckTime }} {{ schedule.timezone }}, alarm &amp; notifikasi suara muncul otomatis.
        </p>
      </div>

      <div class="grid grid-cols-2 gap-2.5">
        <label class="bg-surface-container-low rounded-lg p-2.5 flex flex-col gap-1">
          <span class="font-label-sm text-label-sm text-on-surface-variant">
            Jam Pengingat Utama
          </span>
          <input
            v-model="monevCheckTime"
            type="time"
            class="bg-transparent font-title-md text-title-md text-on-surface focus:outline-none"
            @input="saveMonevCheckTime"
            @change="saveMonevCheckTime"
          />
        </label>

        <div class="bg-surface-container-low rounded-lg p-2.5 flex flex-col gap-1">
          <span class="font-label-sm text-label-sm text-on-surface-variant">
            Zona Waktu
          </span>
          <div class="flex gap-1 pt-0.5">
            <button
              v-for="tz in timezones"
              :key="tz"
              type="button"
              class="flex-1 py-1 rounded-md font-label-md text-label-md"
              :class="
                schedule.timezone === tz
                  ? 'bg-secondary text-on-secondary'
                  : 'bg-surface-container-lowest text-on-surface-variant'
              "
              @click="emit('updateSchedule', { timezone: tz })"
            >
              {{ tz }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Alarm Utama & Eskalasi Snooze (FR-03 & FR-05) -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="font-title-md text-title-md text-on-surface">
            Alarm &amp; Pengingat Ulang (Snooze)
          </h3>
          <p class="font-body-sm text-body-sm text-on-surface-variant">
            Memutar audio pengingat kustom &amp; berhenti otomatis saat Monev terisi.
          </p>
        </div>
        <button
          type="button"
          class="px-3 py-1.5 rounded-lg bg-secondary text-on-secondary font-label-md text-label-md flex items-center gap-1 flex-shrink-0"
          @click="emit('testAlarm')"
        >
          <span class="material-symbols-outlined text-[16px]">volume_up</span>
          <span>Uji Alarm</span>
        </button>
      </div>

      <div class="space-y-2">
        <div
          v-for="alarm in alarms"
          :key="alarm.id"
          class="flex items-center justify-between p-2.5 rounded-lg bg-surface-container-low gap-2"
        >
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <div
              class="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
              :class="
                alarm.kind === 'snooze'
                  ? 'bg-error-container text-on-error-container'
                  : 'bg-surface-container-highest text-on-surface'
              "
            >
              <span class="material-symbols-outlined text-[17px]">
                {{ alarm.icon }}
              </span>
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <p class="font-label-md text-label-md text-on-surface font-semibold truncate">
                  {{ alarm.title }}
                </p>
                <span
                  v-if="alarm.customMessage"
                  class="text-[10px] px-1.5 py-0.5 rounded-full bg-secondary-container text-on-secondary-container font-medium"
                >
                  Pesan Kustom
                </span>
                <span
                  v-if="alarm.soundType && alarm.soundType !== 'voice'"
                  class="text-[10px] px-1.5 py-0.5 rounded-full bg-primary/10 text-primary font-medium"
                >
                  {{ alarm.soundType === 'silent' ? 'Senyap' : alarm.soundType }}
                </span>
              </div>
              <p class="font-body-sm text-body-sm text-on-surface-variant truncate">
                {{ alarm.subtitle }}
              </p>
            </div>
          </div>

          <div class="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              class="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-variant/40 transition-colors"
              title="Kustom Notifikasi & Suara"
              aria-label="Kustom Notifikasi"
              @click="emit('customizeAlarm', alarm)"
            >
              <span class="material-symbols-outlined text-[19px]">tune</span>
            </button>

            <input
              :value="alarm.time"
              type="time"
              aria-label="Ubah jam alarm"
              class="bg-surface-container-lowest rounded-md px-1.5 py-1 font-label-md text-label-md text-primary w-20 text-center"
              @input="handleAlarmTimeInput(alarm.id, alarm.time, $event)"
              @change="handleAlarmTimeInput(alarm.id, alarm.time, $event)"
            />

            <button
              type="button"
              role="switch"
              :aria-checked="alarm.enabled"
              class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full transition-colors"
              :class="alarm.enabled ? 'bg-secondary' : 'bg-outline-variant'"
              @click="emit('toggleAlarm', alarm.id)"
            >
              <span
                class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow transition mt-0.5 ml-0.5"
                :class="alarm.enabled ? 'translate-x-5' : 'translate-x-0'"
              />
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- FR-07 Optional Telegram Webhook Escalation -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h3 class="font-title-md text-title-md text-on-surface">
            Notifikasi Telegram (Opsional)
          </h3>
          <p class="font-body-sm text-body-sm text-on-surface-variant">
            Tersimpan lokal. Mengirim pesan pengingat ke HP saat online jika pukul {{ schedule.monevCheckTime }} {{ schedule.timezone }} masih kosong.
          </p>
        </div>
        <span
          class="bg-surface-container text-on-surface-variant font-label-sm text-label-sm px-2 py-0.5 rounded-full"
        >
          Opsional
        </span>
      </div>

      <div class="space-y-2">
        <input
          v-model="botToken"
          type="password"
          placeholder="Bot Token Telegram (mis. 123456:ABC-DEF...)"
          class="w-full bg-surface-container-low rounded-lg px-3 py-2.5 font-body-sm text-body-sm text-on-surface placeholder:text-outline focus:outline-none focus:ring-2 focus:ring-secondary/40"
        />
        <input
          v-model="chatId"
          type="text"
          placeholder="Chat ID Telegram (mis. 987654321)"
          class="w-full bg-surface-container-low rounded-lg px-3 py-2.5 font-body-sm text-body-sm text-on-surface placeholder:text-outline focus:outline-none focus:ring-2 focus:ring-secondary/40"
        />
      </div>

      <div class="flex items-center justify-between gap-2">
        <span class="font-body-sm text-body-sm text-secondary">
          {{ telegramSavedMsg }}
        </span>
        <button
          type="button"
          class="px-4 py-2 rounded-xl bg-primary text-on-primary font-label-md text-label-md"
          @click="saveTelegramConfig"
        >
          Simpan Telegram
        </button>
      </div>
    </div>

    <!-- App Version & In-App Update Check -->
    <div class="bg-surface-container-lowest rounded-xl p-space-md shadow-sm space-y-3">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h3 class="font-title-md text-title-md text-on-surface flex items-center gap-2">
            <span>Pembaruan Aplikasi</span>
            <span
              class="text-xs font-semibold px-2 py-0.5 rounded-full bg-secondary-container text-on-secondary-container"
            >
              v{{ CURRENT_APP_VERSION }}
            </span>
          </h3>
          <p class="font-body-sm text-body-sm text-on-surface-variant">
            Pembaruan otomatis terpasang langsung di atas versi lama tanpa perlu menghapus aplikasi atau kehilangan data tersimpan.
          </p>
        </div>
      </div>

      <div class="pt-1 flex items-center justify-end">
        <button
          type="button"
          class="px-4 py-2 rounded-xl bg-secondary text-on-secondary font-label-md text-label-md flex items-center gap-1.5 transition-all shadow-sm active:scale-95"
          @click="emit('checkUpdate')"
        >
          <span class="material-symbols-outlined text-[18px]">sync</span>
          <span>Periksa Pembaruan</span>
        </button>
      </div>
    </div>
  </div>
</template>
