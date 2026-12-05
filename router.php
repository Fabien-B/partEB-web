<?php
// Router for `php -S` (see run-local.sh): serve only the apps themselves, never the other files of this
// folder (V1 project, README, config...). On Apache, deploy.sh only sends the app files.
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) ?: '/';

if ($path === '/app') { header('Location: /app/'); exit; }

// Authoring tool
// Published library for the tablets: library.php/manifest.json, library.php/<path>
if (str_starts_with($path, '/library.php/')) {
    $_SERVER['PATH_INFO'] = rawurldecode(substr($path, strlen('/library.php')));
    require __DIR__ . '/library.php';
    exit;
}

if ($path === '/' || $path === '/index.html' || $path === '/style.css' || $path === '/api.php'
    || preg_match('#^/js/([a-z0-9_-]+|vendor/pdf-lib\.esm\.min)\.js$#', $path)) {
    return false;   // let the built-in server handle it
}

// Player (app/), including pdf.js and its fonts
if (preg_match('#^/app/([a-z0-9_-]+\.(html|css|js|svg|webmanifest)|vendor/pdfjs/[A-Za-z0-9_.-]+\.(mjs)|vendor/pdfjs/standard_fonts/[A-Za-z0-9_-]+\.(pfb|ttf))?$#', $path, $m)
    && !str_contains($path, '..')) {
    $types = ['mjs' => 'text/javascript', 'webmanifest' => 'application/manifest+json', 'pfb' => 'application/octet-stream', 'ttf' => 'font/ttf'];
    $ext = pathinfo($path, PATHINFO_EXTENSION);
    if (!isset($types[$ext])) return false;
    $file = __DIR__ . $path;
    if (!is_file($file)) { http_response_code(404); exit; }
    header('Content-Type: ' . $types[$ext]);
    header('Content-Length: ' . filesize($file));
    readfile($file);
    exit;
}

http_response_code(404);
header('Content-Type: text/plain; charset=utf-8');
echo "Introuvable\n";
