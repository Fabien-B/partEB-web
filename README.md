# partEB authoring tool (V2, proof of concept)

Browser tool that replaces the PyQt `manifest_builder.py`. It works on one plain folder of PDFs.
The only database is `manifest.json` at the root of that folder.

## Run it on the laptop

```bash
./run-local.sh /path/to/library   # or set $LIBRARY_ROOT in config.php
```

Then open <http://localhost:8000>. Needs PHP 8 (`sudo apt install php-cli`), nothing else: no database, no build step, no internet.
The server only listens on localhost.

First time: **Carnets & lists → Import a V1 project** with `../partslib.library.json`, then **Save**, then **Scan folder** to find every PDF the V1 project did not know.

## Passwords (read-only and edit access)

Copy `config.example.php` to `config.php` and set two passwords:

```php
$READ_PASSWORD = '...';   // see songs, parts, PDFs, export: change nothing
$EDIT_PASSWORD = '...';   // everything
```

(or the environment variables `PARTEB_READ_PASSWORD` / `PARTEB_EDIT_PASSWORD`). Plain text works; a hash is safer:
`php -r 'echo password_hash("secret", PASSWORD_DEFAULT), "\n";'`.
With no password set, anyone who reaches the server can edit: fine on `localhost`, not on a network.
The server enforces it (a read-only login cannot save or scan), the login lasts 30 days, and changing a password logs everyone out.
Locally, `router.php` (php -S) serves only the app files, never the other files of this folder. On Apache, `deploy.sh` sends only the app files and `.htaccess` blocks `config.php`.

To try from a phone on the same Wi-Fi: `HOST=0.0.0.0 ./run-local.sh`.

## Player (app/, prototype)

`app/` is the musicians' app from the functional spec, as a web app (PWA) without the LAN sessions: open
<http://localhost:8000/app/>, enter the read (or edit) password, pick your instrument, browse by carnet or set list,
open a song. The part is chosen as in the spec (last part played, else preferred voice, else 1st voice; colour falls
back to B&W; asks when there is no part for your instrument). Viewer: pdf.js, tap left/right or arrow/page keys
(pedals) to turn pages, rotation, zoom (buttons, pinch, Ctrl+wheel), part switcher, screen kept on,
song list beside the score as in the editor (☰ or L key; closed at start, over the score on phones).
Per-song memory (part, rotation, zoom) stays on the device and is reset when that PDF changes.
"Enregistrer pour hors-ligne" stores a carnet's or set list's parts for your instrument; the app then opens without
the server, with the other parts greyed out. pdf.js 4.10 is in `app/vendor/` (no CDN, works offline).
Service workers need HTTPS or localhost: on the LAN over plain http the player works, but not offline.

## "Which version?" page

When you don't know which PDF is right for a part, send musicians a link to `app/compare.html?A=path/one.pdf&B=path/two.pdf`
(optional `&q=` replaces the question at the top). It shows the PDFs labelled A, B… side by side (wide screens) or one at
a time (buttons, or keys A/B and ←/→), after the usual password. To build the link in the editor: preview a PDF,
**＋ comparer**, repeat, then open **Comparer A B ↗** and copy its address. The letters follow the link, so the same link always means the same files.

## Deploy to the server

`./deploy.sh user@server:/var/www/parteb` (the target is remembered: next time just `./deploy.sh`; `./deploy.sh -n` for a dry run).
It sends the last commit's app files with rsync over SSH and never touches `config.php` on the server: create that one by hand the first time.

## What is in the library folder

| File | Role |
| --- | --- |
| `manifest.json` | The library: songs, carnets, instruments, versions, set lists, which PDF is which part (path + sha256). |
| `.authoring/review.json` | Scan results waiting for review, and the list of ignored files. |
| `.authoring/hashcache.json` | Checksum cache (path + size + date), so a rescan is fast. |
| `.authoring/backups/` | The last 30 versions of `manifest.json`, one per save. |
| `.authoring/history.json` | What each save changed, in words (History tab). Started from the backups the first time. |
| `.authoring/originals/` | Each PDF as it was before its annotations were baked (same path; dated if baked again). |

Everything is plain text, safe to sync with Nextcloud or Google Drive. Edit in one place at a time: the tool refuses to save if `manifest.json` changed on disk since it was loaded (another edit or a sync), instead of overwriting it. It also checks every minute, when the tab comes back to the front and at the first edit, and shows a banner as soon as someone else has saved, so little work is lost.

## Features (POC)

- **Songs**: title, id, carnet and number, "in carnets" flag, duration (typed as 3:45, stored in seconds, exported to the tablets). Parts table (instrument, voice, version) with PDF preview, missing PDFs flagged, instruments with no part listed. ⧉ reuses a part's PDF for another instrument (e.g. tenor sax and euphonium play the same sheet). Add unclassified PDFs from the song folder or from anywhere.
- **Annotations are baked at import**: Android's PDF renderer does not draw annotations (notes, drawings, text added in a PDF editor). So when a PDF enters the library (accepting a new song, new parts or new content after a scan, or **Ajouter** on a song page), its visible annotations are drawn into the pages and removed, and the file is rewritten in place. The original is kept in `.authoring/originals/`. Links, form fields and hidden annotations stay as they are; a PDF without annotations is not touched. It runs in the browser (pdf-lib 1.17.1, MIT, in `js/vendor/`), so the server needs nothing more than PHP. The rewrite is refused if the file changed since the scan (a sync in progress): scan again. On the server, Nextcloud needs its usual rescan (`occ files:scan`) to see the new file; the sync clients then bring it to the laptops. A PDF over PHP's `post_max_size` (8 MB by default) cannot be sent back: it is reported and enters the library unbaked.
- **History** tab: every save that changed the library, newest first, with what changed in words (songs added or deleted, titles, numbers, parts added, removed or given another PDF, new PDF content, baked annotations, carnets, instruments, versions, set lists), and the unsaved changes on top. Kept in `.authoring/history.json`; the first time it is rebuilt from the backups of the manifest (the last 30 saves). Below, the PDFs kept in `.authoring/originals/` with their total size: preview one (or compare it with the current PDF), and delete the ones you no longer need (all, or those older than one or six months). Edit access only. It says what changed, not who: everyone shares the same passwords.
- **Carnet numbers are never given twice**: deleting a song retires its number in its carnet; a song dropped from the carnets keeps its number (untick "in carnets").
- **Scan folder** (only on request): lists new PDFs grouped into proposed songs (title, carnet and number from the folder name, instrument / voice / colour version from the file name), new PDFs in the folder of a known song (or any subfolder of it, when that folder holds parts of that one song only), PDFs whose content changed, and disappeared PDFs. A disappeared PDF is matched to a new file (same checksum, then similar name or folder) and proposed as a move. Nothing enters the manifest until accepted.
- **Carnets & lists**: carnet order and folder, retired numbers, instruments (order, rename everywhere), versions (open list: B&W, Colour, …), optional published set lists, library version.
- **Save** bumps the library version and date when the catalogue changed, and fills in checksums.
- **Export**: ZIP (a trimmed copy of the library folder: `manifest.json` plus the selected PDFs at their library paths, so it can be unzipped and served as-is) or manifest only, filtered by carnet, instrument and version, with the full catalogue or only the selection. The ZIP is built in the browser.

## Design

- `index.html`, `style.css`, `js/*.js`: static page, plain ES modules.
- `js/storage.js`: the only place that knows where files live. `PhpStorage` talks to `api.php`. A browser folder access or Google Drive implementation would expose the same methods.
- `api.php`: the only server code (list PDFs, read/write the two JSON files, serve a PDF, checksums). Refuses any path outside the library folder and only writes `manifest.json` and `.authoring/*.json`.

## Later, on Apache

Deploy with `deploy.sh` (see above), create `config.php` from `config.example.php` pointing at the Nextcloud folder, with both passwords. After the tool writes files, run `occ files:scan` (cron) so Nextcloud sees them.
