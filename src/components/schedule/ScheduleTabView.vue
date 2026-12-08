<script setup lang="ts">
import { onMounted, onUnmounted, shallowRef, watch } from 'vue'
import { CURRENT_APP_VERSION } from '@/constants/appVersion'
import {
  isNativePlatform,
  registerAppResumeListener
} from '@/services/capacitorBridge'
import {
  checkDeviceAlarmPermissions,
  openDeviceAlarmPermissionSettings,
  type DeviceAlarmPermissions
} from '@/services/monevPortalService'
import type {
  AlarmRule,
  CloudAutofillState,
  InternProfile,
  ScheduleConfig,
  TimezoneLabel
} from '@/types/app'

interface Props {
  schedule: ScheduleConfig
  alarms: ReadonlyArray<AlarmRule>
  profile: InternProfile
  cloudState?: CloudAutofillState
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
