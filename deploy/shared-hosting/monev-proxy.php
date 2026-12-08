<?php
/**
 * Shared Hosting Proxy (Apache + PHP) — Monev Kemnaker API
 * Meneruskan request /monev-api/* dengan header Origin & Referer resmi Kemnaker untuk bypass CORS.
 */

header('Vary: Origin');
$origin = trim((string) ($_SERVER['HTTP_ORIGIN'] ?? ''));
$host = trim((string) ($_SERVER['HTTP_HOST'] ?? ''));
if ($origin !== '') {
    $allowedOrigins = $host !== '' ? ['https://' . $host, 'http://' . $host] : [];
    if (!in_array(rtrim($origin, '/'), $allowedOrigins, true)) {
        http_response_code(403);
        header('Content-Type: application/json');
        echo json_encode(['error' => 'Forbidden: Origin tidak diizinkan.']);
        exit;
    }
    header('Access-Control-Allow-Origin: ' . rtrim($origin, '/'));
}
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Allow-Headers: Authorization, Content-Type, Accept');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'OPTIONS') {
    http_response_code(200);
    exit;
}
if (!in_array($method, ['GET', 'POST'], true)) {
    http_response_code(405);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Method Not Allowed']);
    exit;
}

if (!function_exists('curl_init')) {
    http_response_code(500);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Ekstensi PHP cURL tidak aktif di hosting ini.']);
    exit;
}

$rawPath = $_GET['path'] ?? '';
$cleanPath = trim((string) $rawPath, '/');

if ($cleanPath === '' || strpos($cleanPath, '..') !== false) {
    http_response_code(400);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Invalid API endpoint path']);
    exit;
}

$allowedPatterns = [
    '#^users/me(/home)?$#',
    '#^attendances(/with-daily-log)?$#',
    '#^daily-logs$#',
    '#^holidays$#',
];
$isAllowedPath = false;
foreach ($allowedPatterns as $pattern) {
    if (preg_match($pattern, $cleanPath) === 1) {
        $isAllowedPath = true;
        break;
    }
}
if (!$isAllowedPath) {
    http_response_code(403);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Endpoint tidak diizinkan melalui proxy ini.']);
    exit;
}

$queryParams = $_GET;
unset($queryParams['path']);
$queryString = http_build_query($queryParams);
$targetUrl = 'https://monev-api.maganghub.kemnaker.go.id/api/v1/' . $cleanPath;
if ($queryString !== '') {
    $targetUrl .= '?' . $queryString;
}

$authHeader = $_SERVER['HTTP_AUTHORIZATION']
    ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION']
    ?? '';
if ($authHeader === '' && function_exists('getallheaders')) {
    foreach (getallheaders() as $k => $v) {
        if (strtolower((string) $k) === 'authorization') {
            $authHeader = (string) $v;
            break;
        }
    }
}

$forwardHeaders = [
    'Accept: ' . ($_SERVER['HTTP_ACCEPT'] ?? 'application/json'),
    'Origin: https://monev.maganghub.kemnaker.go.id',
    'Referer: https://monev.maganghub.kemnaker.go.id/',
];

if ($authHeader !== '') {
    $forwardHeaders[] = 'Authorization: ' . $authHeader;
}
if (!empty($_SERVER['CONTENT_TYPE'])) {
    $forwardHeaders[] = 'Content-Type: ' . $_SERVER['CONTENT_TYPE'];
}

$ch = curl_init($targetUrl);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
curl_setopt($ch, CURLOPT_HTTPHEADER, $forwardHeaders);
curl_setopt($ch, CURLOPT_TIMEOUT, 30);

$responseContentType = 'application/json';
curl_setopt($ch, CURLOPT_HEADERFUNCTION, static function ($curl, $headerLine) use (&$responseContentType) {
    if (stripos($headerLine, 'Content-Type:') === 0) {
        $responseContentType = trim(substr($headerLine, strlen('Content-Type:')));
    }
    return strlen($headerLine);
});

if (!in_array($method, ['GET', 'HEAD'], true)) {
    $body = file_get_contents('php://input');
    if ($body !== false && $body !== '') {
        curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    }
}

$responseBody = curl_exec($ch);
$httpStatus = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
$curlError = curl_error($ch);
curl_close($ch);

if ($responseBody === false) {
    http_response_code(502);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Proxy Error', 'message' => $curlError]);
    exit;
}

if ($httpStatus === 204 || $httpStatus === 304) {
    http_response_code($httpStatus);
    exit;
}

http_response_code($httpStatus > 0 ? $httpStatus : 200);
header('Content-Type: ' . $responseContentType);
echo $responseBody;
