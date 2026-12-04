<?php
// partEB published library, read-only, for the tablets.
//
//   GET library.php/manifest.json          the library manifest
//   GET library.php/<path from manifest>   one PDF listed in the manifest (each path segment URL-encoded)
//
// Same layout as an unzipped export, so a tablet only knows "base URL + path": this script for the
// Internet, any static HTTP server (e.g. a phone) on the LAN. Nothing is copied: files are read from the
// library folder. Only manifest.json and the PDFs it lists are served (no .authoring/, no unclassified PDFs).
//
// Access: HTTP Basic auth, any user name, the read (or edit) password from config.php. Also accepts the
// authoring tool's login cookie, so a logged-in browser can open the links. With no password set: open.
// Caching: ETag (PDF: its sha256 from the manifest), If-None-Match -> 304.

declare(strict_types=1);

$LIBRARY_ROOT = getenv('LIBRARY_ROOT') ?: '';
$READ_PASSWORD = '';
$EDIT_PASSWORD = '';
if (is_file(__DIR__ . '/config.php')) {
    include __DIR__ . '/config.php';
    if (getenv('LIBRARY_ROOT')) $LIBRARY_ROOT = getenv('LIBRARY_ROOT');
}
if (getenv('PARTEB_READ_PASSWORD') !== false) $READ_PASSWORD = getenv('PARTEB_READ_PASSWORD');
if (getenv('PARTEB_EDIT_PASSWORD') !== false) $EDIT_PASSWORD = getenv('PARTEB_EDIT_PASSWORD');

function stop(int $code, string $msg): never {
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    header('Cache-Control: no-store');
    echo $msg, "\n";
    exit;
}

function password_ok(string $given): bool {
    global $READ_PASSWORD, $EDIT_PASSWORD;
    foreach ([$READ_PASSWORD, $EDIT_PASSWORD] as $expected) {
        if ($expected === '') continue;
        $ok = (str_starts_with($expected, '$2y$') || str_starts_with($expected, '$argon2'))
            ? password_verify($given, $expected) : hash_equals($expected, $given);
        if ($ok) return true;
    }
    return false;
}

/** Same signed cookie as api.php (key derived from both passwords and api.php's path). */
function cookie_ok(): bool {
    global $READ_PASSWORD, $EDIT_PASSWORD;
    $parts = explode('.', $_COOKIE['partEB'] ?? '');
    if (count($parts) !== 3) return false;
    [$role, $exp, $mac] = $parts;
    if (!in_array($role, ['read', 'edit'], true) || (int)$exp < time()) return false;
    $key = hash('sha256', "partEB|$READ_PASSWORD|$EDIT_PASSWORD|" . __DIR__ . '/api.php', true);
    return hash_equals(hash_hmac('sha256', "$role.$exp", $key), $mac);
}

function basic_password(): ?string {
    if (isset($_SERVER['PHP_AUTH_PW'])) return (string)$_SERVER['PHP_AUTH_PW'];
    // PHP-FPM / CGI: the header is only there if Apache passes it (see .htaccess).
    $h = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if (stripos($h, 'basic ') !== 0) return null;
    $dec = base64_decode(substr($h, 6), true);
    if ($dec === false || !str_contains($dec, ':')) return null;
    return substr($dec, strpos($dec, ':') + 1);
}

if ($_SERVER['REQUEST_METHOD'] !== 'GET' && $_SERVER['REQUEST_METHOD'] !== 'HEAD') stop(405, 'GET only');

if ($READ_PASSWORD !== '' || $EDIT_PASSWORD !== '') {
    $pw = basic_password();
    if (!(($pw !== null && password_ok($pw)) || cookie_ok())) {
        header('WWW-Authenticate: Basic realm="partEB", charset="UTF-8"');
        stop(401, 'Password required');
    }
}

$root = realpath($LIBRARY_ROOT);
if ($LIBRARY_ROOT === '' || $root === false || !is_dir($root)) stop(500, 'Library folder not found');
$manifestFile = "$root/manifest.json";
if (!is_file($manifestFile)) stop(404, 'No manifest');

// The requested path, after "library.php/". PATH_INFO is already URL-decoded.
$rel = ltrim((string)($_SERVER['PATH_INFO'] ?? ''), '/');
if ($rel === '') stop(404, 'Use library.php/manifest.json');

function not_modified(string $etag): void {
    header("ETag: \"$etag\"");
    $inm = $_SERVER['HTTP_IF_NONE_MATCH'] ?? '';
    if ($inm !== '' && in_array("\"$etag\"", array_map('trim', explode(',', $inm)), true)) {
        http_response_code(304);
        exit;
    }
}

if ($rel === 'manifest.json') {
    $data = file_get_contents($manifestFile);
    header('Cache-Control: no-cache');
    not_modified(sha1($data));
    header('Content-Type: application/json; charset=utf-8');
    if (str_contains($_SERVER['HTTP_ACCEPT_ENCODING'] ?? '', 'gzip') && function_exists('gzencode')) {
        $data = gzencode($data, 6);
        header('Content-Encoding: gzip');
        header('Vary: Accept-Encoding');
    }
    header('Content-Length: ' . strlen($data));
    if ($_SERVER['REQUEST_METHOD'] === 'GET') echo $data;
    exit;
}

// A PDF: only if the manifest lists it.
$m = json_decode(file_get_contents($manifestFile), true);
$sha = null;
foreach ($m['songs'] ?? [] as $s) {
    foreach ($s['parts'] ?? [] as $p) {
        if (($p['path'] ?? null) === $rel) { $sha = $p['sha256'] ?? ''; break 2; }
    }
}
if ($sha === null) stop(404, 'Not in the library');
if (str_contains($rel, "\0") || preg_match('#(^|/)\.\.(/|$)#', $rel)) stop(400, 'Bad path');
$full = realpath("$root/$rel");
if ($full === false || !is_file($full)) stop(404, 'Missing file');
if (!str_starts_with($full, "$root/")) stop(403, 'Outside the library');

// A PDF changes only with its checksum; the URL stays the same, so caches must revalidate.
header('Cache-Control: no-cache');
if ($sha !== '') not_modified($sha);
header('Content-Type: application/pdf');
header('Content-Length: ' . filesize($full));
if ($_SERVER['REQUEST_METHOD'] === 'GET') readfile($full);
