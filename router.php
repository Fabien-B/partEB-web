<?php
// Router for `php -S` (see run-local.sh): serve only the app itself, never the other files of this
// folder (V1 project, README, config...). On Apache, .htaccess does the same.
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) ?: '/';
if ($path === '/' || $path === '/index.html' || $path === '/style.css' || $path === '/api.php'
    || preg_match('#^/js/[a-z0-9_-]+\.js$#', $path)) {
    return false;   // let the built-in server handle it
}
http_response_code(404);
header('Content-Type: text/plain; charset=utf-8');
echo "Introuvable\n";
