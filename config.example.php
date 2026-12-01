<?php
// Copy to config.php (not committed, not served). Every setting is optional.

// Library folder, when the LIBRARY_ROOT environment variable cannot be set (e.g. on Apache).
// $LIBRARY_ROOT = '/path/to/library';   // the folder that contains carnets/ (e.g. /var/www/nextcloud/data/<user>/files/<folder>)

// Passwords. With none set, anyone who can reach the server can edit: keep that for localhost.
// Read password: see the songs and parts, preview and export, change nothing.
// Edit password: everything.
// Plain text works; a hash is safer: php -r 'echo password_hash("secret", PASSWORD_DEFAULT), "\n";'
$READ_PASSWORD = '';
$EDIT_PASSWORD = '';
