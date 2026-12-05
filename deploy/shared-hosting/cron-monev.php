<?php
/**
 * Shared Hosting Cron Job — Auto-Fill Monev Pukul 23:00 WIB (CLI Only)
 * Jalankan via cPanel Cron Jobs setiap hari pukul 23:00 WIB:
 * 0 23 * * * /usr/local/bin/php /home/USERNAME/public_html/cron-monev.php >/dev/null 2>&1
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit('Forbidden: CLI only');
}

date_default_timezone_set('Asia/Jakarta');

const KEMNAKER_API_BASE = 'https://monev-api.maganghub.kemnaker.go.id/api/v1';
const MONEV_MIN_CHARS = 100;

// Isi token Anda/tim di sini atau lewat Environment Variable MONEV_ACCOUNTS / MONEV_ACCESS_TOKEN
$telegramBotToken = getenv('TELEGRAM_BOT_TOKEN') ?: '';
$accounts = [];

$envAccounts = getenv('MONEV_ACCOUNTS');
if ($envAccounts) {
    $decoded = json_decode($envAccounts, true);
    if (is_array($decoded)) {
        $accounts = $decoded;
    }
}

if (empty($accounts) && getenv('MONEV_ACCESS_TOKEN')) {
    $accounts[] = [
        'name' => 'Peserta',
        'token' => getenv('MONEV_ACCESS_TOKEN'),
        'telegramChatId' => getenv('TELEGRAM_CHAT_ID') ?: '',
    ];
}

if (empty($accounts)) {
    fwrite(STDERR, "Tidak ada akun dikonfigurasi (set MONEV_ACCOUNTS atau MONEV_ACCESS_TOKEN).\n");
    exit(0);
}

function padMonevText(string $text, string $kind): string
{
    $defaults = [
        'activity' => 'Melaksanakan rangkaian kegiatan operasional harian magang sesuai arahan mentor serta memastikan seluruh target tugas selesai tepat waktu.',
        'lesson' => 'Memperoleh pemahaman praktis mengenai alur kerja tim, koordinasi operasional, komunikasi profesional, serta standar penyelesaian tugas harian di lingkungan magang.',
        'obstacles' => 'Tidak terdapat kendala signifikan selama pelaksanaan kegiatan hari ini; seluruh koordinasi pekerjaan dan penyelesaian tugas bersama tim berjalan lancar sesuai rencana.',
    ];
    $suffixes = [
        'activity' => 'Kegiatan dilaksanakan secara konsisten bersama tim sesuai arahan mentor lapangan dan target evaluasi harian program magang.',
        'lesson' => 'Pembelajaran ini meningkatkan pemahaman terhadap alur kerja tim, standar kualitas operasional, serta ketepatan koordinasi harian di tempat magang.',
        'obstacles' => 'Kendala yang ditemui dapat diatasi dengan baik melalui koordinasi bersama mentor dan rekan tim sehingga seluruh tugas harian tetap berjalan lancar.',
    ];

    $cleaned = trim((string) preg_replace('/\s+/', ' ', $text));
    if (mb_strlen($cleaned) >= MONEV_MIN_CHARS) {
        return $cleaned;
    }
    if ($cleaned === '') {
        return $defaults[$kind];
    }
    $sep = preg_match('/[.!?]$/', $cleaned) ? ' ' : '. ';
    return $cleaned . $sep . $suffixes[$kind];
}

function kemnakerRequest(string $method, string $url, string $token, ?array $body = null): array
{
    $ch = curl_init($url);
    $headers = [
        'Accept: application/json',
        'Authorization: Bearer ' . $token,
        'Origin: https://monev.maganghub.kemnaker.go.id',
        'Referer: https://monev.maganghub.kemnaker.go.id/',
    ];
    if ($body !== null) {
        $headers[] = 'Content-Type: application/json';
        curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
    }
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
    curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
    curl_setopt($ch, CURLOPT_TIMEOUT, 30);

    $raw = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);

    $json = is_string($raw) ? json_decode($raw, true) : null;
    return ['status' => $status, 'json' => is_array($json) ? $json : [], 'raw' => $raw];
}

function sendTelegram(string $botToken, string $chatId, string $message): void
{
    if ($botToken === '' || $chatId === '') {
        return;
    }
    $ch = curl_init("https://api.telegram.org/bot{$botToken}/sendMessage");
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_POST, true);
    curl_setopt($ch, CURLOPT_HTTPHEADER, ['Content-Type: application/json']);
    curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode([
        'chat_id' => $chatId,
        'text' => $message,
        'parse_mode' => 'HTML',
    ]));
    curl_setopt($ch, CURLOPT_TIMEOUT, 15);
    curl_exec($ch);
    curl_close($ch);
}

$todayKey = date('Y-m-d');
$curMonth = date('Y-m-01');
$prevMonth = date('Y-m-01', strtotime('first day of last month'));

foreach ($accounts as $acc) {
    $name = $acc['name'] ?? 'Peserta';
    $token = trim((string) preg_replace('/^Bearer\s+/i', '', (string) ($acc['token'] ?? '')));
    $chatId = (string) ($acc['telegramChatId'] ?? getenv('TELEGRAM_CHAT_ID') ?: '');

    if ($token === '') {
        continue;
    }

    $home = kemnakerRequest('GET', KEMNAKER_API_BASE . '/users/me/home', $token);
    if ($home['status'] === 401 || $home['status'] === 403) {
        sendTelegram($telegramBotToken, $chatId, "⚠️ <b>Auto-Monev 23:00 Gagal ({$name})</b>\nSesi berakhir. Login ulang & perbarui token.");
        continue;
    }
    if ($home['status'] < 200 || $home['status'] >= 300) {
        continue;
    }

    $homeData = $home['json']['data'] ?? $home['json'];
    if (!empty($homeData['has_attendance']) || !empty($homeData['is_scheduled_off_day']) || !empty($homeData['is_holiday'])) {
        continue;
    }

    $userRes = kemnakerRequest('GET', KEMNAKER_API_BASE . '/users/me', $token);
    $userId = $userRes['json']['data']['id'] ?? ($userRes['json']['id'] ?? '');

    $draft = null;
    if ($userId !== '') {
        foreach ([$curMonth, $prevMonth] as $monthStart) {
            $logs = kemnakerRequest('GET', KEMNAKER_API_BASE . "/daily-logs?participant_id={$userId}&date={$monthStart}&limit=100", $token);
            $items = $logs['json']['data'] ?? [];
            if (!is_array($items)) {
                continue;
            }
            $valid = array_filter($items, static function ($l) use ($todayKey) {
                $d = substr((string) ($l['date'] ?? ''), 0, 10);
                return $d !== '' && $d < $todayKey && trim((string) ($l['activity_log'] ?? '')) !== '';
            });
            usort($valid, static fn ($a, $b) => strcmp((string) ($b['date'] ?? ''), (string) ($a['date'] ?? '')));
            if (!empty($valid)) {
                $draft = $valid[0];
                break;
            }
        }
    }

    $post = kemnakerRequest('POST', KEMNAKER_API_BASE . '/attendances/with-daily-log', $token, [
        'date' => $todayKey,
        'status' => 'PRESENT',
        'activity_log' => padMonevText((string) ($draft['activity_log'] ?? ''), 'activity'),
        'lesson_learned' => padMonevText((string) ($draft['lesson_learned'] ?? ''), 'lesson'),
        'obstacles' => padMonevText((string) ($draft['obstacles'] ?? ''), 'obstacles'),
    ]);

    if ($post['status'] >= 200 && $post['status'] < 300) {
        sendTelegram($telegramBotToken, $chatId, "✅ <b>Auto-Monev 23:00 Berhasil ({$name})</b>\nAbsensi {$todayKey} berhasil dikirim.");
    } else {
        sendTelegram($telegramBotToken, $chatId, "❌ <b>Auto-Monev 23:00 Gagal ({$name})</b>\nStatus HTTP {$post['status']}.");
    }
}
