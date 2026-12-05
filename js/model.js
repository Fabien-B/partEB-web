// Library model: manifest helpers, filename guessing, scan, V1 import, export.
// The manifest JSON in the library folder is the only database.

export const FORMAT = 2;

export function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function emptyManifest() {
  return {
    format: FORMAT,
    version: 0,
    date: today(),
    carnets: [],
    instruments: [],
    versions: [
      { id: 'bw', name: 'Noir & blanc' },
      { id: 'colour', name: 'Couleur' },
    ],
    setlists: [],
    songs: [],
  };
}

/** Fill missing keys so older or hand-edited files still load. */
export function normalizeManifest(m) {
  const base = emptyManifest();
  m = { ...base, ...m };
  for (const k of ['carnets', 'instruments', 'versions', 'setlists', 'songs']) if (!Array.isArray(m[k])) m[k] = base[k];
  for (const c of m.carnets) { c.retired = c.retired || []; c.folder = c.folder || ''; }
  for (const s of m.songs) {
    s.parts = s.parts || [];
    if (s.in_carnets === undefined) s.in_carnets = true;
    if (s.carnet === undefined) s.carnet = null;
    if (s.no === undefined) s.no = null;
    if (s.duration === undefined) s.duration = null;
    for (const p of s.parts) { p.version = p.version || defaultVersion(m); p.voice = p.voice ?? ''; }
  }
  return m;
}

/** Song duration: seconds (integer) or null. Typed as "3:45", "3'45", "1:02:30", or whole minutes ("4"). NaN if not understood. */
export function parseDuration(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const m = t.match(/^(?:(\d+)\s*[:h]\s*)?(\d+)\s*[:'’m]\s*(\d{1,2})\s*(?:s|"|″)?$/);
  if (m) {
    if (Number(m[3]) > 59 || (m[1] && Number(m[2]) > 59)) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return /^\d+$/.test(t) ? Number(t) * 60 : NaN;
}

export function formatDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export const defaultVersion = m => (m.versions[0] && m.versions[0].id) || 'bw';

// ---------- text helpers ----------

export function norm(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-zA-Z0-9]+/g, ' ').toLowerCase().trim().replace(/\s+/g, ' ');
}
export const slug = (s, fb = 'item') => norm(s).replace(/ /g, '_') || fb;

export function humanize(s) {
  return String(s).split(/[_\s-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

export const dirname = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const basename = p => p.slice(p.lastIndexOf('/') + 1);
export const stem = p => basename(p).replace(/\.pdf$/i, '');

export function uniqueId(base, taken) {
  let id = base, n = 2;
  while (taken.has(id)) id = `${base}_${n++}`;
  return id;
}

// ---------- guessing (ported from V1 dbMaker) ----------

const INSTRUMENT_ALIASES = [
  ['clarinette basse', 'Clarinette basse'], ['clarinette', 'Clarinette'], ['clarinet', 'Clarinette'], ['cla', 'Clarinette'],
  ['requinto', 'Requinto'],
  ['flute', 'Flute'], ['piccolo', 'Flute'],
  ['saxophone baryton', 'Saxophone baryton'], ['saxophone bar', 'Saxophone baryton'], ['sax baryton', 'Saxophone baryton'], ['sax bar', 'Saxophone baryton'],
  ['saxophone soprano', 'Saxophone soprano'], ['sax soprano', 'Saxophone soprano'], ['soprano', 'Saxophone soprano'],
  ['saxophone tenor', 'Saxophone tenor'], ['sax tenor', 'Saxophone tenor'], ['tenor', 'Saxophone tenor'],
  ['saxophone alto', 'Saxophone alto'], ['sax alto', 'Saxophone alto'], ['saxo', 'Saxophone alto'], ['sax', 'Saxophone alto'], ['alto', 'Saxophone alto'],
  ['trompette', 'Trompette'], ['trumpet', 'Trompette'], ['tp', 'Trompette'], ['bugle', 'Trompette'], ['cornet', 'Trompette'],
  ['trombone', 'Trombone'], ['tb', 'Trombone'],
  ['baryton', 'Euphonium'], ['bariton', 'Euphonium'], ['baritone', 'Euphonium'], ['euphonium', 'Euphonium'], ['bar', 'Euphonium'],
  ['soubassophone', 'Souba'], ['sousaphone', 'Souba'], ['souba', 'Souba'], ['tuba', 'Souba'], ['basse', 'Souba'],
  ['grosse caisse', 'Batterie'], ['caisse claire', 'Batterie'], ['percussions', 'Batterie'], ['percussion', 'Batterie'], ['percu', 'Batterie'], ['drums', 'Batterie'], ['drum', 'Batterie'], ['batterie', 'Batterie'],
  ['hautbois', 'Hautbois'], ['guitare', 'Guitare'], ['voix', 'Voix'],
  ['conducteur', 'Conducteur'], ['full score', 'Conducteur'], ['score', 'Conducteur'], ['partition complete', 'Conducteur'],
];

const COLOUR_WORDS = /\b(couleur|couleurs|color|colour|colors|colours|coul)\b/;

/** Guess instrument, voice and version from a PDF file name. */
export function guessPart(path, m) {
  const text = norm(stem(path));
  let best = '', instrument = '';
  for (const [alias, canonical] of INSTRUMENT_ALIASES) {
    const re = new RegExp(`(^| )${alias.replace(/ /g, ' ?')}( |$|\\d)`);
    if (re.test(text) && alias.length > best.length) { best = alias; instrument = canonical; }
  }
  // Prefer a known instrument whose name appears literally (custom names added by the user).
  for (const known of m.instruments) {
    const k = norm(known);
    if (k.length > best.length && new RegExp(`(^| )${k}( |$|\\d)`).test(text)) { best = k; instrument = known; }
  }
  let voice = '';
  if (best) {
    const after = text.slice(text.search(new RegExp(best.replace(/ /g, ' ?'))) + best.length);
    const mm = after.match(/^ ?(\d{1,2})\b/) || after.match(/^ ?(i{1,3})\b/);
    if (mm) voice = /^\d/.test(mm[1]) ? String(parseInt(mm[1], 10)) : String(mm[1].length);
  }
  if (!voice) { const t = text.match(/ (\d)$/); if (t) voice = t[1]; }
  const version = COLOUR_WORDS.test(text) ? (m.versions.find(v => /col|coul/i.test(v.id))?.id || 'colour') : defaultVersion(m);
  return { instrument, voice: voice || (instrument ? '1' : ''), version };
}

/**
 * A folder holding the PDFs of several songs side by side (a "flat" carnet folder), rather than one song's PDFs:
 * a known carnet folder, or a folder right under the library root.
 */
export function isCarnetFolder(dir, m) {
  return !dir.includes('/') || m.carnets.some(c => c.folder && norm(c.folder) === norm(dir));
}

/**
 * Guess carnet, number and title from a song folder like "carnets/Jaune/Jaune 1 _ I Will Follow Him".
 * The carnet is the closest enclosing folder that matches a known carnet, else the song folder's parent.
 */
export function guessSong(folderPath, m) {
  const flat = isCarnetFolder(folderPath, m);
  const name = flat ? '' : basename(folderPath);
  let parent = flat ? folderPath : dirname(folderPath);
  let carnet = null;
  for (let d = parent; d && !carnet; d = dirname(d)) carnet = findCarnetForFolder(d, m);
  const top = carnet?.folder || parent;
  let no = null, title = name ? humanize(name) : '';
  const mm = name.match(/^\s*([A-Za-zÀ-ÿ]+)\s+(\d+)\s*[_\-–:.]+\s*(.+?)\s*$/) || name.match(/^\s*(\d+)\s*[_\-–:.]+\s*(.+?)\s*$/);
  if (mm) {
    if (mm.length === 4) { no = parseInt(mm[2], 10); title = mm[3].replace(/_/g, ' ').trim(); }
    else { no = parseInt(mm[1], 10); title = mm[2].replace(/_/g, ' ').trim(); }
  }
  return { carnet: carnet ? carnet.id : (top ? slug(basename(top)) : null), carnetName: carnet ? carnet.name : humanize(basename(top)), carnetFolder: top, no, title };
}

/** The carnet stored in this folder: same folder path, else same name as the folder's last part. */
export function findCarnetForFolder(folder, m) {
  const f = norm(folder), last = norm(basename(folder));
  return m.carnets.find(c => c.folder && norm(c.folder) === f)
    || m.carnets.find(c => norm(c.name) === last || norm(c.id) === last || (c.folder && norm(basename(c.folder)) === last)) || null;
}

/** For files lying directly in a carnet folder: guess a song title from the file name minus the instrument. */
function titleFromFileName(path) {
  let t = norm(stem(path));
  let cut = t.length;
  for (const [alias] of INSTRUMENT_ALIASES) {
    const i = t.search(new RegExp(`(^| )${alias.replace(/ /g, ' ?')}( |$|\\d)`));
    if (i > 0 && i < cut) cut = i;
  }
  t = t.slice(0, cut).replace(/ (\d+|i{1,3})$/, '').trim();
  return humanize(t || stem(path));
}

// ---------- queries ----------

export function songFolder(song) {
  const dirs = new Map();
  for (const p of song.parts) { const d = dirname(p.path); dirs.set(d, (dirs.get(d) || 0) + 1); }
  return [...dirs.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Folder → the songs with parts lying directly in it (carnet folders left out: they hold many songs). */
export function songsByFolder(m) {
  const map = new Map();
  for (const s of m.songs) for (const p of s.parts) {
    const d = dirname(p.path);
    if (isCarnetFolder(d, m)) continue;
    if (!map.has(d)) map.set(d, new Set());
    map.get(d).add(s);
  }
  return map;
}

/**
 * The song a folder belongs to: the closest folder, itself or an enclosing one below the carnet folder,
 * that holds parts, when they are all of one song. A folder used by a single song takes its subfolders with it.
 */
export function songForFolder(dir, byFolder, m) {
  for (let d = dir; d && !isCarnetFolder(d, m); d = dirname(d)) {
    const songs = byFolder.get(d);
    if (songs) return songs.size === 1 ? [...songs][0] : null;
  }
  return null;
}

export function usedNumbers(m, carnetId, exceptSongId = null) {
  const used = new Map();
  for (const s of m.songs) if (s.carnet === carnetId && s.no != null && s.id !== exceptSongId) used.set(s.no, s);
  return used;
}

export function nextFreeNumber(m, carnetId) {
  const c = m.carnets.find(x => x.id === carnetId);
  const all = [...usedNumbers(m, carnetId).keys(), ...(c ? c.retired : [])];
  return all.length ? Math.max(...all) + 1 : 1;
}

/** Problems that block saving or exporting, as human-readable strings. */
export function validate(m) {
  const errors = [];
  const ids = new Set();
  const carnetIds = new Set(m.carnets.map(c => c.id));
  for (const s of m.songs) {
    if (!s.id) errors.push(`Un morceau n’a pas d’identifiant (« ${s.title} »)`);
    if (ids.has(s.id)) errors.push(`Identifiant de morceau en double : ${s.id}`);
    ids.add(s.id);
    if (!s.title) errors.push(`Le morceau ${s.id} n’a pas de titre`);
    if (s.carnet && !carnetIds.has(s.carnet)) errors.push(`${s.title} : carnet inconnu ${s.carnet}`);
    const seen = new Set();
    for (const p of s.parts) {
      if (!p.instrument) errors.push(`${s.title} : une partie n’a pas d’instrument (${p.path})`);
      const key = `${p.instrument}|${p.voice}|${p.version}`;
      if (seen.has(key)) errors.push(`${s.title} : deux parties pour ${p.instrument} ${p.voice || ''} (${p.version})`);
      seen.add(key);
    }
  }
  for (const c of m.carnets) {
    const byNo = new Map();
    for (const s of m.songs.filter(s => s.carnet === c.id && s.no != null)) {
      if (byNo.has(s.no)) errors.push(`Carnet ${c.name} : numéro ${s.no} pris par « ${byNo.get(s.no).title} » et « ${s.title} »`);
      byNo.set(s.no, s);
      if (c.retired.includes(s.no)) errors.push(`Carnet ${c.name} : le numéro ${s.no} est retiré et ne peut pas être donné à « ${s.title} »`);
    }
  }
  return errors;
}

export function missingInstruments(m, song) {
  const have = new Set(song.parts.map(p => p.instrument));
  return m.instruments.filter(i => !have.has(i) && i !== 'Conducteur');
}

export function sortSongs(m, songs) {
  const order = new Map(m.carnets.map((c, i) => [c.id, i]));
  return [...songs].sort((a, b) =>
    (order.get(a.carnet) ?? 999) - (order.get(b.carnet) ?? 999) ||
    (a.no ?? 1e9) - (b.no ?? 1e9) ||
    a.title.localeCompare(b.title));
}

export function sortParts(m, parts) {
  const io = new Map(m.instruments.map((x, i) => [x, i]));
  const vo = new Map(m.versions.map((x, i) => [x.id, i]));
  return [...parts].sort((a, b) =>
    (io.get(a.instrument) ?? 999) - (io.get(b.instrument) ?? 999) ||
    a.instrument.localeCompare(b.instrument) ||
    String(a.voice).localeCompare(String(b.voice), undefined, { numeric: true }) ||
    (vo.get(a.version) ?? 99) - (vo.get(b.version) ?? 99));
}

// ---------- scan ----------

function similarity(a, b) {
  const ta = new Set(norm(a).split(' ')), tb = new Set(norm(b).split(' '));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(1, new Set([...ta, ...tb]).size);
}

const rid = () => Math.random().toString(36).slice(2, 10);

/**
 * Compare the library folder with the manifest. Returns review items; never touches the manifest.
 * hashFn(paths) -> {path: sha256}
 */
export async function scan(m, review, files, hashFn, log = () => {}) {
  const fileMap = new Map(files.map(f => [f.path, f]));
  const known = new Map();
  for (const s of m.songs) for (const p of s.parts) known.set(p.path, { song: s, part: p });
  const ignored = new Set(review.ignored || []);
  // Keep pending proposals the user has not handled yet, drop the ones that no longer apply.
  const pendingPaths = new Set();
  const keep = (review.items || []).filter(it => {
    if (it.type === 'new_song' || it.type === 'add_parts') {
      it.parts = it.parts.filter(p => fileMap.has(p.path) && !known.has(p.path));
      it.parts.forEach(p => pendingPaths.add(p.path));
      return it.parts.length > 0;
    }
    return false;            // relink / missing / changed are recomputed every scan
  });

  const items = [...keep];
  const missing = [...known.values()].filter(k => !fileMap.has(k.part.path));
  const maybeChanged = [...known.values()].filter(k => {
    const f = fileMap.get(k.part.path);
    return f && (k.part.size !== f.size || k.part.mtime !== f.mtime);
  });
  let newFiles = files.filter(f => !known.has(f.path) && !ignored.has(f.path) && !pendingPaths.has(f.path));
  log(`${files.length} PDF sur le disque, ${known.size} connus, ${newFiles.length} nouveaux, ${missing.length} manquants`);

  // Changed files: confirm with the checksum.
  const touchUp = [];
  if (maybeChanged.length) {
    log(`Vérification de ${maybeChanged.length} fichier(s) dont la taille ou la date a changé…`);
    const h = await hashFn(maybeChanged.map(k => k.part.path));
    for (const k of maybeChanged) {
      const f = fileMap.get(k.part.path);
      if (k.part.sha256 && h[k.part.path] !== k.part.sha256) {
        items.push({ id: rid(), type: 'changed', song_id: k.song.id, path: k.part.path, sha256: h[k.part.path], size: f.size, mtime: f.mtime });
      } else {
        touchUp.push({ path: k.part.path, sha256: h[k.part.path], size: f.size, mtime: f.mtime });  // same content or no hash yet
      }
    }
  }

  // Disappeared files: try to find where they went (same checksum, then similar name/folder).
  if (missing.length && newFiles.length) {
    log(`Recherche de ${missing.length} fichier(s) manquant(s) parmi ${newFiles.length} nouveau(x)…`);
    const h = await hashFn(newFiles.map(f => f.path));
    const used = new Set();
    for (const k of missing) {
      let match = null, reason = '';
      if (k.part.sha256) {
        match = newFiles.find(f => !used.has(f.path) && h[f.path] === k.part.sha256);
        if (match) reason = 'même contenu (déplacé ou renommé)';
      }
      if (!match) {
        let best = 0;
        for (const f of newFiles) {
          if (used.has(f.path)) continue;
          let score = similarity(stem(f.path), stem(k.part.path));
          if (basename(f.path) === basename(k.part.path)) score = Math.max(score, 0.9);
          if (dirname(f.path) === dirname(k.part.path)) score += 0.2;
          else score += 0.1 * similarity(dirname(f.path), dirname(k.part.path));
          if (score > best) { best = score; match = f; }
        }
        if (best < 0.6) match = null;
        else reason = 'nom ou dossier proche, contenu différent';
      }
      if (match) {
        used.add(match.path);
        items.push({ id: rid(), type: 'relink', song_id: k.song.id, from: k.part.path, to: match.path, reason,
          sha256: h[match.path], size: match.size, mtime: match.mtime });
      } else {
        items.push({ id: rid(), type: 'missing', song_id: k.song.id, path: k.part.path });
      }
    }
    newFiles = newFiles.filter(f => !used.has(f.path));
  } else {
    for (const k of missing) items.push({ id: rid(), type: 'missing', song_id: k.song.id, path: k.part.path });
  }

  // New files: group by folder into proposed songs, or extra parts for the one song that uses the folder
  // or an enclosing folder.
  const byFolder = songsByFolder(m);
  const groups = new Map();
  for (const f of newFiles) {
    const d = dirname(f.path);
    const key = isCarnetFolder(d, m) ? `${d}#${norm(titleFromFileName(f.path))}` : d;   // flat carnet folder: group by title
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  for (const [key, group] of groups) {
    const folder = key.split('#')[0];
    const parts = sortParts(m, group.map(f => ({ path: f.path, size: f.size, mtime: f.mtime, include: true, ...guessPart(f.path, m) })));
    const song = key.includes('#') ? null : songForFolder(folder, byFolder, m);
    if (song) {
      items.push({ id: rid(), type: 'add_parts', song_id: song.id, folder, parts });
    } else {
      const g = guessSong(folder, m);
      if (isCarnetFolder(folder, m)) g.title = titleFromFileName(group[0].path);
      items.push({ id: rid(), type: 'new_song', folder, title: g.title, carnet: g.carnet, carnetName: g.carnetName,
        carnetFolder: g.carnetFolder, no: g.no, in_carnets: true, parts });
    }
  }
  const order = { relink: 0, changed: 1, missing: 2, add_parts: 3, new_song: 4 };
  items.sort((a, b) => order[a.type] - order[b.type] || String(a.folder || a.path || a.from).localeCompare(String(b.folder || b.path || b.from), undefined, { numeric: true }));
  return { review: { scanned_at: new Date().toISOString(), items, ignored: [...ignored] }, touchUp };
}

// ---------- V1 import ----------

/** Convert a V1 dbMaker project (.library.json) into a V2 manifest. */
export function importV1(v1) {
  const m = emptyManifest();
  m.version = (v1.manifest && v1.manifest.version) || 0;
  const carnetMap = new Map();
  const instruments = new Set();
  for (const s of v1.songs || []) {
    const book = (s.books || [])[0];
    let carnet = null;
    if (book) {
      const id = slug(book.bookname);
      if (!carnetMap.has(id)) {
        const folder = (s.parts[0]?.pdf_path || '').split('/')[0];
        carnetMap.set(id, { id, name: humanize(book.bookname), folder: norm(folder) === norm(book.bookname) ? folder : '', retired: [] });
      }
      carnet = id;
    }
    m.songs.push({
      id: s.id, title: s.title, carnet, no: book ? book.no || null : null, in_carnets: true,
      parts: (s.parts || []).map(p => { instruments.add(p.instrument); return { instrument: p.instrument, voice: p.voice || '', version: 'bw', path: p.pdf_path }; }),
    });
  }
  const colourOrder = ['jaune', 'orange', 'rouge', 'rose', 'bleu', 'vert'];
  m.carnets = [...carnetMap.values()].sort((a, b) => (colourOrder.indexOf(a.id) + 1 || 99) - (colourOrder.indexOf(b.id) + 1 || 99));
  const pref = ['Flute', 'Clarinette', 'Saxophone alto', 'Trompette', 'Saxophone tenor', 'Euphonium', 'Trombone', 'Souba',
    'Hautbois', 'Clarinette basse', 'Saxophone soprano', 'Saxophone baryton', 'Requinto', 'Batterie', 'Guitare', 'Voix', 'Conducteur'];
  m.instruments = [...pref.filter(i => instruments.has(i)), ...[...instruments].filter(i => !pref.includes(i)).sort()];
  return m;
}

// ---------- export ----------

/**
 * Tablet manifest + list of PDFs to pack. The ZIP is a trimmed copy of the library folder: the same
 * manifest format and every PDF at its library path, so an unzipped export can be served as-is.
 * opts: {carnets:Set|null (null=all, '' key = no carnet), instruments:Set|null, versions:Set|null,
 *        notInCarnets:bool, fullCatalogue:bool, songId:string|undefined (only this song's parts, all of them)}
 */
export function buildExport(m, opts) {
  const files = [];
  const songs = [];
  const packed = new Set();   // library paths already in the ZIP: a PDF shared by several parts is packed once
  const songWanted = s => opts.songId ? s.id === opts.songId :
    (!opts.carnets || opts.carnets.has(s.carnet || '')) && (s.in_carnets || opts.notInCarnets);
  const partWanted = p => !!opts.songId ||
    (!opts.instruments || opts.instruments.has(p.instrument)) && (!opts.versions || opts.versions.has(p.version));
  for (const s of sortSongs(m, m.songs)) {
    const sw = songWanted(s);
    if (!sw && !opts.fullCatalogue) continue;
    const parts = [];
    for (const p of sortParts(m, s.parts)) {
      const wanted = sw && partWanted(p);
      if (!wanted && !opts.fullCatalogue) continue;
      if (wanted && !packed.has(p.path)) { packed.add(p.path); files.push({ path: p.path }); }
      parts.push({ instrument: p.instrument, voice: p.voice || '', version: p.version, path: p.path, sha256: p.sha256 || null, size: p.size ?? null });
    }
    if (!parts.length && !opts.fullCatalogue) continue;
    songs.push({ id: s.id, title: s.title, carnet: s.carnet, no: s.no, in_carnets: s.in_carnets, duration: s.duration ?? null, parts });
  }
  const manifest = {
    format: FORMAT, version: m.version, date: m.date,
    carnets: m.carnets.map(c => ({ id: c.id, name: c.name })),
    instruments: m.instruments, versions: m.versions,
    setlists: m.setlists, songs,
  };
  return { manifest, files };
}

// ---------- history ----------

/**
 * What changed from manifest a to manifest b, in words, for the History tab.
 * Returns [{label, lines: [string], lib?: true}]: one group per song changed, then one (lib) for the rest.
 * opts.baked: Set of PDF paths whose annotations were baked in at import (mentioned on the part).
 */
export function manifestChanges(a, b, opts = {}) {
  a = normalizeManifest(structuredClone(a));
  b = normalizeManifest(structuredClone(b));
  const baked = opts.baked || new Set();
  const groups = [];
  const group = (label, lines, lib = false) => { if (lines.length) groups.push({ label, lines, ...(lib && { lib }) }); };
  const q = s => `« ${s} »`;
  const carnetName = (m, id) => m.carnets.find(c => c.id === id)?.name || id;
  const place = (m, s) => (s.carnet ? carnetName(m, s.carnet) + (s.no != null ? ' ' + s.no : '') : 'hors carnet');
  const songLabel = (m, s) => (s.carnet ? place(m, s) + ' · ' : '') + s.title;
  const verName = (m, id) => m.versions.find(v => v.id === id)?.name || id;
  const partLabel = (m, p) => `${p.instrument || '(sans instrument)'}${p.voice ? ' ' + p.voice : ''} (${verName(m, p.version)})`;
  const bakedNote = p => (baked.has(p.path) ? ', annotations intégrées' : '');

  // Songs: same id, else (id changed) same title.
  const pairs = [];
  const left = new Map(a.songs.map(s => [s.id, s]));
  const added = [];
  for (const s of b.songs) {
    if (left.has(s.id)) { pairs.push([left.get(s.id), s]); left.delete(s.id); } else added.push(s);
  }
  for (const s of [...added]) {
    const old = [...left.values()].find(o => norm(o.title) === norm(s.title));
    if (old) { pairs.push([old, s]); left.delete(old.id); added.splice(added.indexOf(s), 1); }
  }

  for (const [x, y] of pairs) {
    const lines = [];
    if (x.title !== y.title) lines.push(`titre : ${q(x.title)} → ${q(y.title)}`);
    if (x.id !== y.id) lines.push(`identifiant : ${x.id} → ${y.id}`);
    if (x.carnet !== y.carnet || x.no !== y.no) lines.push(`place : ${place(a, x)} → ${place(b, y)}`);
    if ((x.duration ?? null) !== (y.duration ?? null)) {
      lines.push(x.duration == null ? `durée : ${formatDuration(y.duration)}` : y.duration == null ? 'durée effacée'
        : `durée : ${formatDuration(x.duration)} → ${formatDuration(y.duration)}`);
    }
    if (x.in_carnets !== y.in_carnets) lines.push(y.in_carnets ? 'remis dans les carnets' : 'retiré des carnets (garde son numéro)');
    // Parts: same PDF path, else same instrument, voice and version (the PDF was moved or replaced).
    const oldParts = [...x.parts];
    const take = pred => { const i = oldParts.findIndex(pred); return i < 0 ? null : oldParts.splice(i, 1)[0]; };
    const newParts = [];
    const matched = [];
    for (const p of y.parts) { const o = take(o => o.path === p.path); o ? matched.push([o, p]) : newParts.push(p); }
    for (const p of [...newParts]) {
      const o = take(o => o.instrument === p.instrument && (o.voice || '') === (p.voice || '') && o.version === p.version);
      if (o) { matched.push([o, p]); newParts.splice(newParts.indexOf(p), 1); }
    }
    for (const [o, p] of matched) {
      if (partLabel(a, o) !== partLabel(b, p)) lines.push(`partie ${partLabel(a, o)} → ${partLabel(b, p)}`);
      if (o.path !== p.path) lines.push(`${partLabel(b, p)} : autre PDF, ${basename(o.path)} → ${basename(p.path)}${bakedNote(p)}`);
      else if (o.sha256 && p.sha256 && o.sha256 !== p.sha256) lines.push(`${partLabel(b, p)} : nouveau contenu du PDF${bakedNote(p)}`);
    }
    for (const p of newParts) lines.push(`partie ajoutée : ${partLabel(b, p)}${bakedNote(p)}`);
    for (const o of oldParts) lines.push(`partie retirée : ${partLabel(a, o)}`);
    group(songLabel(b, y), lines);
  }
  for (const s of added) {
    const n = s.parts.length, nb = s.parts.filter(p => baked.has(p.path)).length;
    group(songLabel(b, s), [`nouveau morceau, ${n} partie${n > 1 ? 's' : ''}` + (n ? ' : ' + s.parts.map(p => partLabel(b, p)).join(', ') : '')
      + (nb ? ` (annotations intégrées dans ${nb} PDF)` : '')]);
  }
  for (const s of left.values()) group(songLabel(a, s), [`morceau supprimé (${s.parts.length} partie${s.parts.length > 1 ? 's' : ''})`]);

  // The rest of the library.
  const lines = [];
  const byId = list => new Map(list.map(x => [x.id, x]));
  const order = (xs, ys, key) => { const common = new Set(xs.map(key).filter(k => ys.some(y => key(y) === k))); return xs.map(key).filter(k => common.has(k)).join('|') !== ys.map(key).filter(k => common.has(k)).join('|'); };
  const ca = byId(a.carnets), cb = byId(b.carnets);
  for (const c of b.carnets) {
    const o = ca.get(c.id);
    if (!o) { lines.push(`carnet ajouté : ${c.name}`); continue; }
    if (o.name !== c.name) lines.push(`carnet ${q(o.name)} renommé ${q(c.name)}`);
    if (o.folder !== c.folder) lines.push(`carnet ${c.name} : dossier ${q(o.folder)} → ${q(c.folder)}`);
    const plus = c.retired.filter(n => !o.retired.includes(n)), minus = o.retired.filter(n => !c.retired.includes(n));
    if (plus.length) lines.push(`carnet ${c.name} : numéro${plus.length > 1 ? 's' : ''} ${plus.join(', ')} retiré${plus.length > 1 ? 's' : ''}`);
    if (minus.length) lines.push(`carnet ${c.name} : numéro${minus.length > 1 ? 's' : ''} ${minus.join(', ')} de nouveau disponible${minus.length > 1 ? 's' : ''}`);
  }
  for (const c of a.carnets) if (!cb.has(c.id)) lines.push(`carnet supprimé : ${c.name}`);
  if (order(a.carnets, b.carnets, c => c.id)) lines.push('ordre des carnets modifié');
  const ia = new Set(a.instruments), ib = new Set(b.instruments);
  const iPlus = b.instruments.filter(i => !ia.has(i)), iMinus = a.instruments.filter(i => !ib.has(i));
  if (iPlus.length === 1 && iMinus.length === 1) lines.push(`instrument ${q(iMinus[0])} renommé ${q(iPlus[0])}`);
  else {
    if (iPlus.length) lines.push(`instrument${iPlus.length > 1 ? 's' : ''} ajouté${iPlus.length > 1 ? 's' : ''} : ${iPlus.join(', ')}`);
    if (iMinus.length) lines.push(`instrument${iMinus.length > 1 ? 's' : ''} supprimé${iMinus.length > 1 ? 's' : ''} : ${iMinus.join(', ')}`);
  }
  if (order(a.instruments, b.instruments, i => i)) lines.push('ordre des instruments modifié');
  const va = byId(a.versions), vb = byId(b.versions);
  for (const v of b.versions) {
    const o = va.get(v.id);
    if (!o) lines.push(`version ajoutée : ${v.name}`);
    else if (o.name !== v.name) lines.push(`version ${q(o.name)} renommée ${q(v.name)}`);
  }
  for (const v of a.versions) if (!vb.has(v.id)) lines.push(`version supprimée : ${v.name}`);
  if (order(a.versions, b.versions, v => v.id)) lines.push('ordre des versions modifié');
  const la = byId(a.setlists);
  const title = id => b.songs.find(s => s.id === id)?.title || a.songs.find(s => s.id === id)?.title || id;
  for (const l of b.setlists) {
    const o = la.get(l.id);
    if (!o) { lines.push(`programme ajouté : ${l.name} (${l.songs.length} morceaux)`); continue; }
    if (o.name !== l.name) lines.push(`programme ${q(o.name)} renommé ${q(l.name)}`);
    const plus = l.songs.filter(id => !o.songs.includes(id)), minus = o.songs.filter(id => !l.songs.includes(id));
    if (plus.length) lines.push(`programme ${l.name} : ajouté ${plus.map(title).join(', ')}`);
    if (minus.length) lines.push(`programme ${l.name} : retiré ${minus.map(title).join(', ')}`);
    if (!plus.length && !minus.length && o.songs.join('|') !== l.songs.join('|')) lines.push(`programme ${l.name} : ordre modifié`);
  }
  for (const l of a.setlists) if (!b.setlists.some(x => x.id === l.id)) lines.push(`programme supprimé : ${l.name}`);
  group('Carnets, instruments, versions et programmes', lines, true);
  return groups;
}
