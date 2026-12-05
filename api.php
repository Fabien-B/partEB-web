<?php
// partEB authoring tool: the only server code. A tiny storage API over one library folder.
// Library root: env LIBRARY_ROOT, else $LIBRARY_ROOT in config.php next to this file.
//
//   GET  api.php?a=info
//   GET  api.php?a=list                      -> every PDF under the root (path, size, mtime)
//   GET  api.php?a=read&f=manifest.json      -> file content, ETag header
//   POST api.php?a=write&f=manifest.json     -> body = JSON; header X-If-Match = ETag read (or "new")
//   GET  api.php?a=stamp                     -> {file: ETag} of the JSON files, to notice someone else's save
//   GET  api.php?a=pdf&p=Jaune/x.pdf         -> the PDF, inline
//   POST api.php?a=hash                      -> body {"paths": [...]} -> {"hashes": {path: sha256}}
//   GET  api.php?a=backups                   -> {"backups": [name, ...]} saved copies of manifest.json, oldest first
//   GET  api.php?a=read&f=.authoring/backups/manifest-20261201-230848.json   -> one of them
//   GET  api.php?a=originals                 -> {"files": [{path, size, mtime}]} PDFs kept under .authoring/originals/
//   POST api.php?a=delorig                   -> body {"paths": [...]} (paths as listed) -> deletes those originals
//   POST api.php?a=putpdf&p=Jaune/x.pdf      -> body = new PDF (annotations baked); header X-If-Match = "size:mtime"
//                                               of the file it replaces. The original goes to .authoring/originals/.
//   POST api.php?a=login                     -> body {"password": "..."} -> {"role": "read"|"edit"}
//   POST api.php?a=logout
//
// Access: when $READ_PASSWORD and/or $EDIT_PASSWORD are set (config.php, or env PARTEB_READ_PASSWORD /
// PARTEB_EDIT_PASSWORD), every call needs a login. The read password gives read-only access, the edit
// password full access. With no password set, everyone can edit (fine on localhost only).

declare(strict_types=1);

$LIBRARY_ROOT = getenv('LIBRARY_ROOT') ?: '';
$READ_PASSWORD = '';
$EDIT_PASSWORD = '';
if (is_file(__DIR__ . '/config.php')) {
    include __DIR__ . '/config.php';            // may set $LIBRARY_ROOT, $READ_PASSWORD, $EDIT_PASSWORD
    if (getenv('LIBRARY_ROOT')) $LIBRARY_ROOT = getenv('LIBRARY_ROOT');
}
if (getenv('PARTEB_READ_PASSWORD') !== false) $READ_PASSWORD = getenv('PARTEB_READ_PASSWORD');
if (getenv('PARTEB_EDIT_PASSWORD') !== false) $EDIT_PASSWORD = getenv('PARTEB_EDIT_PASSWORD');

const TOOL_DIR = '.authoring';                  // review list, hash cache, backups live here
const WRITABLE = '#^(manifest\.json|\.authoring/[a-z0-9_-]+\.json)$#';
const BACKUP = '#^\.authoring/backups/manifest-\d{8}-\d{6}\.json$#';   // readable, never written through the API
const ORIGINALS = TOOL_DIR . '/originals';
const MAX_BACKUPS = 30;

function fail(int $code, string $msg): never {
    http_response_code($code);
    header('Content-Type: application/json');
    echo json_encode(['error' => $msg]);
    exit;
}

function send_json($data): never {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ---------------------------------------------------------------- access control
// Login gives a signed cookie "role.expiry.hmac". The key is derived from both passwords,
// so changing a password logs everybody out. No session files.

const AUTH_COOKIE = 'partEB';
const AUTH_DAYS = 30;
$AUTH_ON = $READ_PASSWORD !== '' || $EDIT_PASSWORD !== '';

function auth_key(): string {
    global $READ_PASSWORD, $EDIT_PASSWORD;
    return hash('sha256', "partEB|$READ_PASSWORD|$EDIT_PASSWORD|" . __FILE__, true);
}

/** Plain text, or a password_hash() value. */
function password_matches(string $given, string $expected): bool {
    if ($expected === '') return false;
    if (str_starts_with($expected, '$2y$') || str_starts_with($expected, '$argon2')) return password_verify($given, $expected);
    return hash_equals($expected, $given);
}

function set_auth_cookie(string $value, int $expires): void {
    setcookie(AUTH_COOKIE, $value, ['expires' => $expires, 'path' => '/', 'httponly' => true, 'samesite' => 'Strict']);
}

function current_role(): ?string {
    global $AUTH_ON;
    if (!$AUTH_ON) return 'edit';
    $parts = explode('.', $_COOKIE[AUTH_COOKIE] ?? '');
    if (count($parts) !== 3) return null;
    [$role, $exp, $mac] = $parts;
    if (!in_array($role, ['read', 'edit'], true) || (int)$exp < time()) return null;
    return hash_equals(hash_hmac('sha256', "$role.$exp", auth_key()), $mac) ? $role : null;
}

$root = realpath($LIBRARY_ROOT);
if ($LIBRARY_ROOT === '' || $root === false || !is_dir($root)) {
    fail(500, 'Dossier de la bibliothèque introuvable. Définir LIBRARY_ROOT (variable d’environnement ou config.php). Valeur actuelle : "' . $LIBRARY_ROOT . '"');
}

// Resolve a library-relative path, refusing anything outside the root.
function lib_path(string $root, string $rel, bool $mustExist = true): string {
    $rel = str_replace('\\', '/', $rel);
    if ($rel === '' || str_contains($rel, "\0") || $rel[0] === '/' || preg_match('#(^|/)\.\.(/|$)#', $rel)) {
        fail(400, 'Chemin invalide');
    }
    $full = $root . '/' . $rel;
    $check = $mustExist ? realpath($full) : realpath(dirname($full));
    if ($check === false) fail(404, 'Introuvable : ' . $rel);
    if ($check !== $root && !str_starts_with($check, $root . '/')) fail(403, 'Hors de la bibliothèque');
    return $full;
}

function list_pdfs(string $root): array {
    $out = [];
    $it = new RecursiveIteratorIterator(
        new RecursiveCallbackFilterIterator(
            new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS),
            fn($f) => $f->getFilename()[0] !== '.'           // skip hidden files and folders
        )
    );
    foreach ($it as $f) {
        if (!$f->isFile() || strtolower($f->getExtension()) !== 'pdf') continue;
        $out[] = [
            'path' => substr($f->getPathname(), strlen($root) + 1),
            'size' => $f->getSize(),
            'mtime' => $f->getMTime(),
        ];
    }
    usort($out, fn($a, $b) => strnatcasecmp($a['path'], $b['path']));
    return $out;
}

function atomic_write(string $path, string $data): void {
    if (!is_dir(dirname($path))) mkdir(dirname($path), 0775, true);
    $tmp = $path . '.tmp-' . bin2hex(random_bytes(4));
    if (file_put_contents($tmp, $data) === false || !rename($tmp, $path)) {
        @unlink($tmp);
        fail(500, 'Échec de l’écriture');
    }
}

$a = $_GET['a'] ?? '';

if ($a === 'login') {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST uniquement');
    if (!$AUTH_ON) send_json(['role' => 'edit']);
    $given = (string)(json_decode(file_get_contents('php://input'), true)['password'] ?? '');
    $role = password_matches($given, $EDIT_PASSWORD) ? 'edit' : (password_matches($given, $READ_PASSWORD) ? 'read' : null);
    if (!$role) { sleep(1); fail(401, 'Mot de passe incorrect'); }   // slows down guessing
    $exp = time() + AUTH_DAYS * 86400;
    set_auth_cookie("$role.$exp." . hash_hmac('sha256', "$role.$exp", auth_key()), $exp);
    send_json(['role' => $role]);
}
if ($a === 'logout') {
    set_auth_cookie('', time() - 3600);
    send_json(['ok' => true]);
}

$ROLE = current_role();
if ($ROLE === null) fail(401, 'Connexion requise');
if ($ROLE !== 'edit' && in_array($a, ['write', 'hash', 'putpdf', 'backups', 'originals', 'delorig'], true)) fail(403, 'Accès en lecture seule');

switch ($a) {
    case 'info':
        send_json([
            'root' => basename($root),
            'has_manifest' => is_file("$root/manifest.json"),
            'writable' => is_writable($root),
            'role' => $ROLE,
            'auth' => $AUTH_ON,
        ]);

    case 'stamp':
        $out = [];
        foreach ($ROLE === 'edit' ? ['manifest.json', TOOL_DIR . '/review.json'] : ['manifest.json'] as $f) {
            $out[$f] = is_file("$root/$f") ? sha1_file("$root/$f") : 'new';
        }
        send_json($out);

    case 'list':
        send_json(['files' => list_pdfs($root)]);

    case 'read':
        $f = $_GET['f'] ?? '';
        if (!preg_match(WRITABLE, $f) && !preg_match(BACKUP, $f)) fail(400, 'Lecture non autorisée');
        if ($ROLE !== 'edit' && $f !== 'manifest.json') fail(403, 'Accès en lecture seule');
        $full = "$root/$f";
        if (!is_file($full)) fail(404, 'Introuvable');
        $data = file_get_contents($full);
        header('ETag: "' . sha1($data) . '"');
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        echo $data;
        exit;

    case 'write':
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST uniquement');
        $f = $_GET['f'] ?? '';
        if (!preg_match(WRITABLE, $f)) fail(400, 'Écriture non autorisée');
        $body = file_get_contents('php://input');
        if (json_decode($body) === null) fail(400, 'Le contenu n’est pas du JSON');
        $full = "$root/$f";
        $expected = trim($_SERVER['HTTP_X_IF_MATCH'] ?? '', '"');
        $current = is_file($full) ? file_get_contents($full) : null;
        $currentTag = $current === null ? 'new' : sha1($current);
        if ($expected !== '*' && $expected !== $currentTag) {
            fail(409, 'Le fichier a changé sur le disque depuis son chargement (autre modification ou synchronisation). Recharger la page avant d’enregistrer.');
        }
        if ($current !== null && $f === 'manifest.json') {
            $bdir = "$root/" . TOOL_DIR . '/backups';
            if (!is_dir($bdir)) mkdir($bdir, 0775, true);
            file_put_contents("$bdir/manifest-" . date('Ymd-His') . '.json', $current);
            $old = glob("$bdir/manifest-*.json");
            sort($old);
            foreach (array_slice($old, 0, max(0, count($old) - MAX_BACKUPS)) as $o) @unlink($o);
        }
        atomic_write($full, $body);
        header('ETag: "' . sha1($body) . '"');
        send_json(['ok' => true, 'etag' => sha1($body)]);

    case 'pdf':
        $full = lib_path($root, $_GET['p'] ?? '');
        if (strtolower(pathinfo($full, PATHINFO_EXTENSION)) !== 'pdf') fail(400, 'Ce n’est pas un PDF');
        header('Content-Type: application/pdf');
        header('Content-Disposition: inline; filename="' . rawurlencode(basename($full)) . '"');
        header('Content-Length: ' . filesize($full));
        header('Cache-Control: private, max-age=60');
        readfile($full);
        exit;

    case 'putpdf':
        // Replace a library PDF by a new version of it (made in the browser: annotations baked into the
        // page). Refused if the file changed since the browser read it (a sync, another edit).
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST uniquement');
        $full = lib_path($root, $_GET['p'] ?? '');
        if (strtolower(pathinfo($full, PATHINFO_EXTENSION)) !== 'pdf') fail(400, 'Ce n’est pas un PDF');
        $rel = substr(realpath($full), strlen($root) + 1);
        if (str_starts_with($rel, '.')) fail(403, 'Fichier interne');
        clearstatcache();
        if (trim($_SERVER['HTTP_X_IF_MATCH'] ?? '', '"') !== filesize($full) . ':' . filemtime($full)) {
            fail(409, 'Le PDF a changé sur le disque depuis son analyse (synchronisation ?). Relancer l’analyse.');
        }
        $body = file_get_contents('php://input');
        if (!str_starts_with($body, '%PDF-')) fail(400, 'Le contenu reçu n’est pas un PDF (fichier trop gros pour le serveur ?)');
        // Keep the original, at the same path under .authoring/originals/ (dated if one is already there).
        $orig = "$root/" . ORIGINALS . "/$rel";
        if (file_exists($orig)) $orig = substr($orig, 0, -4) . '.' . date('Ymd-His') . '.pdf';
        if (!is_dir(dirname($orig)) && !mkdir(dirname($orig), 0775, true) || !copy($full, $orig)) {
            fail(500, 'Impossible de garder une copie de l’original');
        }
        $mode = fileperms($full) & 0777;
        atomic_write($full, $body);
        @chmod($full, $mode);
        clearstatcache();
        send_json([
            'size' => filesize($full),
            'mtime' => filemtime($full),
            'sha256' => hash('sha256', $body),
            'original' => substr($orig, strlen($root) + 1),
        ]);

    case 'backups':
        $names = array_map('basename', glob("$root/" . TOOL_DIR . '/backups/manifest-*.json') ?: []);
        sort($names);
        send_json(['backups' => array_values(array_filter($names, fn($n) => preg_match(BACKUP, TOOL_DIR . "/backups/$n")))]);

    case 'originals':
        $dir = "$root/" . ORIGINALS;
        $out = [];
        if (is_dir($dir)) {
            foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS)) as $f) {
                if (!$f->isFile()) continue;
                $out[] = ['path' => substr($f->getPathname(), strlen($dir) + 1), 'size' => $f->getSize(), 'mtime' => $f->getMTime()];
            }
        }
        usort($out, fn($a, $b) => $b['mtime'] <=> $a['mtime'] ?: strnatcasecmp($a['path'], $b['path']));
        send_json(['files' => $out]);

    case 'delorig':
        // Delete kept originals (paths relative to .authoring/originals/), then the folders left empty.
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST uniquement');
        $paths = json_decode(file_get_contents('php://input'), true)['paths'] ?? null;
        if (!is_array($paths)) fail(400, 'Chemins manquants');
        $base = realpath("$root/" . ORIGINALS);
        if ($base === false) fail(404, 'Aucun original gardé');
        $n = 0;
        foreach ($paths as $p) {
            $real = realpath(lib_path($root, ORIGINALS . '/' . (string)$p));
            if (!str_starts_with($real, $base . '/') || !is_file($real)) fail(400, 'Pas un original gardé : ' . $p);
            if (!unlink($real)) fail(500, 'Suppression impossible : ' . $p);
            $n++;
            for ($d = dirname($real); $d !== $base && str_starts_with($d, $base . '/'); $d = dirname($d)) {
                if (!@rmdir($d)) break;   // stops at the first folder that is not empty
            }
        }
        send_json(['deleted' => $n]);

    case 'hash':
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail(405, 'POST uniquement');
        $req = json_decode(file_get_contents('php://input'), true);
        $paths = $req['paths'] ?? null;
        if (!is_array($paths)) fail(400, 'Chemins manquants');
        // Cache keyed by path + size + mtime so a rescan does not rehash everything.
        $cacheFile = "$root/" . TOOL_DIR . '/hashcache.json';
        $cache = is_file($cacheFile) ? (json_decode(file_get_contents($cacheFile), true) ?: []) : [];
        $out = [];
        $dirty = false;
        foreach ($paths as $p) {
            $full = lib_path($root, (string)$p);
            $key = $p . '|' . filesize($full) . '|' . filemtime($full);
            if (!isset($cache[$key])) {
                $cache[$key] = hash_file('sha256', $full);
                $dirty = true;
            }
            $out[$p] = $cache[$key];
        }
        if ($dirty) atomic_write($cacheFile, json_encode($cache, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
        send_json(['hashes' => $out]);

    default:
        fail(400, 'Action inconnue');
}
