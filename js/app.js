// partEB authoring tool: UI. Plain ES modules, no build step.
import { PhpStorage } from './storage.js';
import { ZipWriter } from './zip.js';
import * as M from './model.js';
import { bakeAnnotations } from './bake.js';

const storage = new PhpStorage();
const REVIEW_FILE = '.authoring/review.json';
const HISTORY_FILE = '.authoring/history.json';
const ORIGINALS_DIR = '.authoring/originals/';

const S = {
  m: M.emptyManifest(),          // manifest (the database)
  review: { items: [], ignored: [] },
  files: [], fileMap: new Map(),
  snapshot: '',                  // manifest content at last load/save, to know if version must bump
  dirty: false,
  tab: 'songs',
  songId: null,
  filter: { q: '', carnet: '*', dropped: true },
  previewPath: null,
  setlistId: null,
  slq: '',                       // search box for songs to add to the set list
  slOpen: false,                 // that song list is unfolded
  byInstr: { instrument: null, carnet: null },   // "Par instrument" view (read only)
  busy: false,
  conflict: false,               // someone else saved since this page loaded
  readOnly: false,               // logged in with the read password
  auth: false,                   // the server asks for a password
  base: null,                    // copy of the manifest as last loaded/saved, to show what changed
  origin: new WeakMap(),         // current song/part object -> its copy in S.base
  browse: { open: false, q: '', dirs: new Set() },
  compare: [],                   // PDFs picked for a "which version?" page (app/compare.html), labelled A, B…
  baked: new Set(),              // PDFs whose annotations were baked since the last save (noted in the history)
  history: { entries: null, originals: null, sel: new Set(), loading: false, error: '', rebuilt: false },
};

const $ = sel => document.querySelector(sel);
const SMALL = matchMedia('(max-width: 640px)');   // phone: list and song editor shown one at a time
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const song = id => S.m.songs.find(s => s.id === id);
const carnet = id => S.m.carnets.find(c => c.id === id);
const carnetLabel = id => (id ? (carnet(id)?.name || id) : '—');

function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}
function status(msg) { $('#status').textContent = msg || ''; }
function touch() {
  if (!S.dirty) checkOthers();   // first edit since load/save: make sure nobody saved in the meantime
  S.dirty = true; updateHeader();
}

// ---------------------------------------------------------------- unsaved changes

/** Remember the manifest as it is on disk, so edits can be shown until the next save. */
function takeBaseline() {
  S.base = structuredClone(S.m);
  S.origin = new WeakMap();
  S.m.songs.forEach((s, i) => {
    const b = S.base.songs[i];
    S.origin.set(s, b);
    s.parts.forEach((p, j) => S.origin.set(p, b.parts[j]));
  });
}

const SONG_FIELDS = ['title', 'id', 'carnet', 'no', 'in_carnets', 'duration'];
const PART_FIELDS = ['instrument', 'voice', 'version', 'path', 'sha256'];

/** What changed in a song since the last save. */
function songDiff(s) {
  const b = S.origin.get(s);
  const parts = new Map();          // part -> 'added' | Set of changed fields
  for (const p of s.parts) {
    const bp = S.origin.get(p);
    if (!bp) parts.set(p, 'added');
    else {
      const f = new Set(PART_FIELDS.filter(k => (bp[k] ?? '') !== (p[k] ?? '')));
      if (f.size) parts.set(p, f);
    }
  }
  if (!b) return { added: true, base: null, fields: new Set(), parts, removed: [], changed: true };
  const fields = new Set(SONG_FIELDS.filter(k => (b[k] ?? null) !== (s[k] ?? null)));
  const removed = b.parts.map((bp, j) => ({ bp, j })).filter(({ bp }) => !s.parts.some(p => S.origin.get(p) === bp));
  return { added: false, base: b, fields, parts, removed, changed: !!(fields.size || parts.size || removed.length) };
}

function removedSongs() {
  if (!S.base) return [];
  const alive = new Set(S.m.songs.map(s => S.origin.get(s)));
  return S.base.songs.filter(b => !alive.has(b));
}

const before = v => ` title="Avant : ${esc(v === '' || v == null ? '(vide)' : v)}"`;

function contentKey(m) {
  return JSON.stringify({ ...m, version: 0, date: '', songs: m.songs.map(s => ({ ...s, parts: s.parts.map(p => ({ ...p, mtime: 0 })) })) });
}

// ---------------------------------------------------------------- someone else saved

/**
 * Everyone shares one password, so two people can edit at once. The server refuses a save over a newer
 * manifest (nothing is lost on disk); this warns early, instead of at save time, after all the edits.
 */
async function checkOthers() {
  if (S.conflict || document.body.classList.contains('login')) return S.conflict;
  try { S.conflict = (await storage.changedFiles()).length > 0; } catch { return false; }   // offline: try later
  if (S.conflict) showConflict();
  return S.conflict;
}

function showConflict() {
  const c = $('#conflict');
  c.hidden = false;
  c.innerHTML = S.readOnly || !S.dirty
    ? `La bibliothèque a été modifiée par quelqu’un d’autre. <button data-act="reload">Recharger</button>`
    : `<strong>La bibliothèque a été modifiée par quelqu’un d’autre depuis le chargement de la page.</strong>
       Vos modifications ne pourront pas être enregistrées : notez-les, rechargez, puis refaites-les.
       <button data-act="reload">Recharger (perd vos modifications)</button>`;
}

// Not while saving: the page's own write would look like someone else's.
setInterval(() => S.busy || checkOthers(), 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !S.busy) checkOthers(); });

// ---------------------------------------------------------------- load / save

async function load() {
  status('Chargement…');
  let info;
  try { info = await storage.info(); } catch (e) {
    if (e.status === 401) return showLogin();
    status('');
    $('#view').innerHTML = `<div class="pad errors">Impossible d’accéder à la bibliothèque : ${esc(e.message)}</div>`;
    return;
  }
  S.auth = !!info.auth;
  S.readOnly = info.role !== 'edit';
  document.body.classList.remove('login');
  document.body.classList.toggle('readonly', S.readOnly);
  if (S.readOnly && !['songs', 'instr', 'export'].includes(S.tab)) S.tab = 'songs';
  try {
    const [m, review, files] = await Promise.all([storage.readJson('manifest.json'),
      S.readOnly ? null : storage.readJson(REVIEW_FILE), storage.listPdfs()]);
    S.m = M.normalizeManifest(m || M.emptyManifest());
    S.review = review || { items: [], ignored: [] };
    setFiles(files);
    S.snapshot = m ? contentKey(S.m) : '';
    takeBaseline();
    S.dirty = false;
    S.conflict = false; $('#conflict').hidden = true;
    status(`${info.root} : ${files.length} PDF` + (m ? '' : ' · pas encore de manifeste (analyser le dossier ou importer un projet V1)'));
    if (!m && S.tab === 'songs' && !S.readOnly) S.tab = 'library';
  } catch (e) {
    if (e.status === 401) return showLogin();
    status('');
    $('#view').innerHTML = `<div class="pad errors">Impossible d’accéder à la bibliothèque : ${esc(e.message)}</div>`;
    return;
  }
  render();
}

function showLogin(error = '') {
  status('');
  document.body.classList.add('login');
  $('#libinfo').textContent = '';
  $('#view').innerHTML = `<form id="login-form" class="login-box">
    <h2>Bibliothèque partEB</h2>
    <label for="login-pw">Mot de passe</label>
    <input type="password" id="login-pw" autocomplete="current-password" required autofocus>
    ${error ? `<div class="errors mini">${esc(error)}</div>` : ''}
    <button class="primary">Se connecter</button>
    <p class="mini muted">Selon le mot de passe, l’accès est en lecture seule ou en modification.</p></form>`;
  $('#login-pw').focus();
}

document.addEventListener('submit', async e => {
  if (e.target.id !== 'login-form') return;
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try { await storage.login($('#login-pw').value); load(); }
  catch (err) { showLogin(err.status === 401 ? 'Mot de passe incorrect.' : 'Connexion impossible : ' + err.message); }
});

async function logout() {
  if (S.dirty && !confirm('Des modifications ne sont pas enregistrées. Se déconnecter quand même ?')) return;
  try { await storage.logout(); } catch { /* the cookie is gone anyway */ }
  location.reload();
}

function setFiles(files) { S.files = files; S.fileMap = new Map(files.map(f => [f.path, f])); }

/** Fill checksums for parts whose file exists but has none (or whose file changed size/date). */
async function fillHashes() {
  const todo = [];
  for (const s of S.m.songs) for (const p of s.parts) {
    const f = S.fileMap.get(p.path);
    if (f && (!p.sha256 || p.size !== f.size || p.mtime !== f.mtime)) todo.push(p);
  }
  if (!todo.length) return;
  const h = await storage.hashes([...new Set(todo.map(p => p.path))], (d, n) => status(`Calcul des empreintes ${d}/${n}…`));
  for (const p of todo) { const f = S.fileMap.get(p.path); p.sha256 = h[p.path]; p.size = f.size; p.mtime = f.mtime; }
}

async function save() {
  if (S.busy || S.readOnly) return;
  if (await checkOthers()) return toast('Pas enregistré : la bibliothèque a été modifiée par quelqu’un d’autre (voir le bandeau).', 8000);
  S.busy = true;
  try {
    await fillHashes();
    if (contentKey(S.m) !== S.snapshot) { S.m.version = (S.m.version || 0) + 1; S.m.date = M.today(); }
    const changes = M.manifestChanges(S.base || M.emptyManifest(), S.m, { baked: S.baked });
    await storage.writeJson('manifest.json', S.m);
    await storage.writeJson(REVIEW_FILE, S.review);
    let histErr = '';
    try { await recordHistory(changes); } catch (e) { histErr = e.message; }
    S.baked.clear();
    S.snapshot = contentKey(S.m);
    takeBaseline();
    S.dirty = false;
    const errs = M.validate(S.m);
    status(`Enregistré · version ${S.m.version}` + (errs.length ? ` · ${errs.length} problème(s) à corriger avant l’export` : ''));
    toast(histErr ? `Enregistré, mais l’historique n’a pas pu être mis à jour : ${histErr}` : 'Enregistré', histErr ? 8000 : 3500);
  } catch (e) {
    if (e.status === 409) { S.conflict = true; showConflict(); }   // saved by someone else in the last seconds
    toast('Échec de l’enregistrement : ' + e.message, 8000);
    status('Échec de l’enregistrement');
  } finally { S.busy = false; render(); }
}

async function runScan() {
  if (S.busy) return;
  S.busy = true;
  try {
    status('Analyse…');
    setFiles(await storage.listPdfs());
    const { review, touchUp } = await M.scan(S.m, S.review, S.files, paths => storage.hashes(paths, (d, n) => status(`Empreintes ${d}/${n}…`)), status);
    for (const t of touchUp) for (const s of S.m.songs) for (const p of s.parts) if (p.path === t.path) Object.assign(p, { sha256: t.sha256, size: t.size, mtime: t.mtime });
    S.review = review;
    touch();
    const n = review.items.length;
    status(`Analyse terminée : ${n} élément(s) à vérifier`);
    S.tab = 'review';
  } catch (e) { toast('Échec de l’analyse : ' + e.message, 8000); status(''); }
  finally { S.busy = false; render(); }
}

// ---------------------------------------------------------------- rendering

function updateHeader() {
  $('#libinfo').textContent = `v${S.m.version} · ${S.m.date} · ${S.m.songs.length} morceaux`;
  $('#btn-save').classList.toggle('dirty', S.dirty);
  if (S.conflict) showConflict();   // its wording depends on unsaved changes
  $('#role').hidden = !S.readOnly;
  $('#btn-logout').hidden = !S.auth;
  const n = S.review.items.length;
  $('#review-count').textContent = n ? String(n) : '';
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === S.tab));
  $('#preview').classList.toggle('hidden', S.tab === 'library' || S.tab === 'export');
  $('#split-preview').hidden = S.tab === 'library' || S.tab === 'export';
}

/** Re-render part of the page without losing the focused field (so Tab keeps working). */
function keepFocus(fn) {
  const a = document.activeElement;
  let sel = null, pos = null;
  if (a && a !== document.body && $('#view').contains(a)) {
    sel = a.id ? '#' + CSS.escape(a.id) : a.tagName.toLowerCase() + Object.entries(a.dataset).map(([k, v]) =>
      `[data-${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}="${CSS.escape(v)}"]`).join('');
    try { pos = a.selectionStart; } catch { /* not a text field */ }
  }
  fn();
  if (!sel) return;
  const b = document.querySelector(sel);
  if (!b) return;
  b.focus({ preventScroll: true });
  if (pos != null) try { b.setSelectionRange(pos, pos); } catch { /* not a text field */ }
}

function render() {
  updateHeader();
  const v = $('#view');
  const scroll = v.querySelector('.editor')?.scrollTop;
  const listScroll = v.querySelector('.songlist ul')?.scrollTop;
  keepFocus(() => ({ songs: renderSongs, instr: renderByInstrument, review: renderReview, library: renderLibrary, export: renderExport, history: renderHistory })[S.tab](v));
  if (scroll && v.querySelector('.editor')) v.querySelector('.editor').scrollTop = scroll;
  if (listScroll && v.querySelector('.songlist ul')) v.querySelector('.songlist ul').scrollTop = listScroll;
}

/** Songs tab: redraw only the song editor (part edits do not change the list). */
function renderEditor() {
  const ed = $('#view .editor');
  if (S.tab !== 'songs' || !ed) return render();
  updateHeader();
  keepFocus(() => { ed.innerHTML = songEditor(song(S.songId)); });
  renderSongList();
}

/** Songs tab: redraw only the song list (search box keeps focus). */
function renderSongList() {
  const ul = $('#view .songlist ul');
  if (S.tab !== 'songs' || !ul) return render();
  ul.innerHTML = songListHtml();
}

/** Review tab: redraw only one card. */
function renderCard(it) {
  const el = document.querySelector(`[data-card="${CSS.escape(it.id)}"]`);
  if (S.tab !== 'review' || !el) return render();
  updateHeader();
  keepFocus(() => { el.innerHTML = reviewCard(it); });
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** "＋ comparer" on the previewed PDF, and the link to the comparison page once something is picked. */
function updateCompare() {
  const i = S.compare.indexOf(S.previewPath);
  const b = $('#preview-cmp');
  b.hidden = !previewable(S.previewPath) || (i < 0 && S.compare.length >= LETTERS.length);
  b.textContent = i < 0 ? '＋ comparer' : `✓ ${LETTERS[i]} (retirer)`;
  const a = $('#cmp-link');
  a.hidden = $('#cmp-clear').hidden = !S.compare.length;
  a.textContent = `Comparer ${[...S.compare.keys()].map(k => LETTERS[k]).join(' ')} ↗`;
  a.href = 'app/compare.html?' + new URLSearchParams(S.compare.map((p, k) => [LETTERS[k], p]));
}
$('#preview-cmp').onclick = () => {
  const i = S.compare.indexOf(S.previewPath);
  i < 0 ? S.compare.push(S.previewPath) : S.compare.splice(i, 1);
  updateCompare();
};
$('#cmp-clear').onclick = () => { S.compare = []; updateCompare(); };

/** PDF address that changes with the file, so the browser cache never shows an older version (e.g. before baking). */
const pdfLink = path => storage.pdfUrl(path) + '&v=' + (S.fileMap.get(path)?.mtime ?? '');

/** A PDF the preview can show: one in the library, or a kept original (History tab). */
const previewable = path => S.fileMap.has(path) || String(path).startsWith(ORIGINALS_DIR);

function preview(path) {
  S.previewPath = path;
  const exists = previewable(path);
  $('#preview-name').textContent = path + (exists ? '' : ' (fichier introuvable)');
  $('#preview-name').title = path;
  const a = $('#preview-open');
  a.hidden = !exists; a.href = pdfLink(path);
  updateCompare();
  $('#preview-frame').src = exists ? pdfLink(path) + '#view=FitH' : 'about:blank';
  document.body.classList.add('has-preview');   // small screens: shows the preview as a bottom sheet
  document.querySelectorAll('[data-preview]').forEach(el => el.classList.toggle('sel', el.dataset.preview === path));
}

const carnetOptions = (sel, extra = '') =>
  `<option value="">— sans carnet —</option>` + S.m.carnets.map(c => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('') + extra;
const versionOptions = sel => S.m.versions.map(v => `<option value="${esc(v.id)}" ${v.id === sel ? 'selected' : ''}>${esc(v.name)}</option>`).join('');
const NEW_INSTR = '__new_instrument__';
/** Instrument dropdown: existing instruments first, plus "New instrument…" to add a name. */
const instrumentSelect = (val, attrs) => {
  const known = S.m.instruments.includes(val);
  return `<select class="instr" ${attrs} ${val ? '' : 'style="border-color:var(--warn)"'}>
    ${val ? '' : '<option value="" selected>?</option>'}
    ${S.m.instruments.map(i => `<option value="${esc(i)}" ${i === val ? 'selected' : ''}>${esc(i)}</option>`).join('')}
    ${val && !known ? `<option value="${esc(val)}" selected>${esc(val)} (nouveau)</option>` : ''}
    <option value="${NEW_INSTR}">＋ Nouvel instrument…</option></select>`;
};
/** Value of an instrument dropdown after a change; asks for the name when "New instrument…" is picked. null = cancelled. */
function pickedInstrument(t) {
  if (t.value !== NEW_INSTR) return t.value;
  const name = (prompt('Nom du nouvel instrument') || '').trim();
  if (!name) return null;
  const same = S.m.instruments.find(i => M.norm(i) === M.norm(name));
  return same || name;
}

// ----- Songs tab

function filteredSongs() {
  const q = M.norm(S.filter.q);
  return M.sortSongs(S.m, S.m.songs.filter(s =>
    (S.filter.carnet === '*' || (s.carnet || '') === S.filter.carnet) &&
    (S.filter.dropped || s.in_carnets) &&
    (!q || M.norm(s.title).includes(q) || M.norm(s.id).includes(q) || String(s.no) === q)));
}

function renderSongs(v) {
  const html = `<div class="songs songs-tab ${song(S.songId) ? 'has-song' : ''}"><div class="songlist"><div class="filters">
    <input id="f-q" placeholder="Chercher un titre ou un numéro" value="${esc(S.filter.q)}">
    <select id="f-carnet"><option value="*">Tous les carnets</option>${S.m.carnets.map(c => `<option value="${esc(c.id)}" ${S.filter.carnet === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
      <option value="" ${S.filter.carnet === '' ? 'selected' : ''}>Sans carnet</option></select>
    <label class="mini"><input type="checkbox" id="f-dropped" ${S.filter.dropped ? 'checked' : ''}> afficher les morceaux retirés des carnets</label>
    <button data-act="new-song">+ Nouveau morceau</button></div><ul>${songListHtml()}</ul></div><div class="splitter" data-split="list" title="Glisser pour redimensionner (double-clic : taille d’origine)"></div><div class="editor">${songEditor(song(S.songId))}</div></div>`;
  v.innerHTML = html;
}

function songListHtml() {
  const list = filteredSongs();
  let html = '', group = null;
  for (const s of list) {
    if (s.carnet !== group) { group = s.carnet; html += `<h4>${esc(carnetLabel(group))}</h4>`; }
    const missing = s.parts.some(p => !S.fileMap.has(p.path));
    const d = songDiff(s);
    const mark = d.added ? '<span class="mark add" title="Nouveau morceau, non enregistré">●</span>'
      : d.changed ? '<span class="mark chg" title="Modifié, non enregistré">●</span>' : '<span class="mark"></span>';
    html += `<li data-song="${esc(s.id)}" class="${s.id === S.songId ? 'sel' : ''} ${s.in_carnets ? '' : 'dropped'}">
      ${mark}<span class="no">${s.no != null ? s.no : ''}</span>
      <span class="t">${esc(s.title)}</span><span class="spacer"></span>
      ${missing ? '<span class="tag bad" title="Des PDF manquent sur le disque">!</span>' : ''}
      <span class="muted mini">${s.parts.length}</span></li>`;
  }
  if (!list.length) html += `<li class="muted">${S.m.songs.length ? 'Aucun morceau ne correspond' : 'Aucun morceau pour l’instant : analyser le dossier ou importer un projet V1'}</li>`;
  const gone = removedSongs();
  if (gone.length) {
    html += `<h4>Supprimés, non enregistré</h4>`;
    for (const b of gone) html += `<li class="removed" title="Supprimé : disparaîtra à l’enregistrement">
      <span class="mark del">●</span><span class="no">${b.no != null ? b.no : ''}</span><span class="t">${esc(b.title)}</span></li>`;
  }
  return html;
}

/** Read-only song page (read password). */
function songView(s) {
  const verName = id => S.m.versions.find(v => v.id === id)?.name || id;
  const parts = M.sortParts(S.m, s.parts);
  const missingInstr = M.missingInstruments(S.m, s);
  return `
  <div class="edit-head"><button class="back" data-act="back-list" title="Retour à la liste">←</button><h2>${esc(s.title || '(sans titre)')}</h2><span class="spacer"></span>
    <button data-act="zip-song" ${s.parts.length ? '' : 'disabled'} title="ZIP avec le manifeste complet et toutes les parties de ce morceau">Exporter</button></div>
  <div class="form">
    <label>Carnet</label><span>${esc(carnetLabel(s.carnet))}${s.no != null ? ` · n° ${s.no}` : ''}</span>
    <label>Dans les carnets</label><span>${s.in_carnets ? 'oui' : 'non, retiré des carnets'}</span>
    ${s.duration != null ? `<label>Durée</label><span>${M.formatDuration(s.duration)}</span>` : ''}
  </div>
  <h3>Parties (${parts.length})</h3>
  <table><thead><tr><th>Instrument</th><th>Voix</th><th>Version</th><th>Fichier</th></tr></thead><tbody>
  ${parts.map(p => `<tr class="clickable ${S.previewPath === p.path ? 'sel' : ''}" data-preview="${esc(p.path)}">
    <td>${esc(p.instrument)}</td><td>${esc(p.voice || '—')}</td><td>${esc(verName(p.version))}</td>
    <td class="file" title="${esc(p.path)}">${S.fileMap.has(p.path) ? '' : '<span class="tag bad">manquant</span> '}${esc(M.basename(p.path))}</td></tr>`).join('')}
  </tbody></table>
  ${missingInstr.length ? `<p class="mini muted">Aucune partie pour : ${missingInstr.map(esc).join(', ')}</p>` : ''}`;
}

function songEditor(s) {
  if (!s) return `<p class="muted">Choisir un morceau.</p>`;
  if (S.readOnly) return songView(s);
  const used = M.usedNumbers(S.m, s.carnet, s.id);
  const c = carnet(s.carnet);
  let numNote = '';
  if (s.carnet && s.no != null) {
    if (used.has(s.no)) numNote = `<span class="tag bad">déjà pris par ${esc(used.get(s.no).title)}</span>`;
    else if (c && c.retired.includes(s.no)) numNote = `<span class="tag bad">numéro retiré</span>`;
  }
  const free = s.carnet ? M.nextFreeNumber(S.m, s.carnet) : null;
  const parts = M.sortParts(S.m, s.parts);
  const missingInstr = M.missingInstruments(S.m, s);
  const inFolder = M.songFolder(s);
  const unassigned = unassignedFiles();
  const byFolder = M.songsByFolder(S.m);
  const sameFolder = unassigned.filter(f => M.songForFolder(M.dirname(f.path), byFolder, S.m) === s);
  const D = songDiff(s), b = D.base;
  const fc = k => D.fields.has(k) ? `class="chg"${before(k === 'carnet' ? carnetLabel(b[k]) : k === 'in_carnets' ? (b[k] ? 'oui' : 'non') : k === 'duration' ? M.formatDuration(b[k]) : b[k])}` : '';
  const verName = id => S.m.versions.find(v => v.id === id)?.name || id;
  const state = D.added ? '<span class="tag add">nouveau · non enregistré</span>'
    : D.changed ? '<span class="tag chg">modifié · non enregistré</span>' : '';
  return `
  <div class="edit-head"><button class="back" data-act="back-list" title="Retour à la liste">←</button><h2>${esc(s.title || '(sans titre)')}</h2>${state}<span class="spacer"></span>
    <button data-act="zip-song" ${s.parts.length ? '' : 'disabled'} title="ZIP avec le manifeste complet et toutes les parties de ce morceau">Exporter</button>
    <button class="primary ${S.dirty ? 'dirty' : ''}" data-act="save" ${S.dirty ? '' : 'disabled'} title="Enregistrer toutes les modifications (Ctrl+S)">Enregistrer</button></div>
  <div class="form">
    <label>Titre</label><input data-song-field="title" value="${esc(s.title)}" ${fc('title')}>
    <label>Identifiant</label><span><input data-song-field="id" value="${esc(s.id)}" ${fc('id')}> ${help('Sert aux tablettes à reconnaître le morceau : éviter de le changer une fois publié.')}</span>
    <label>Carnet</label><span><select data-song-field="carnet" ${fc('carnet')}>${carnetOptions(s.carnet)}</select>
      Numéro <input type="number" min="1" data-song-field="no" value="${s.no ?? ''}" ${fc('no')}> ${numNote}
      ${s.carnet && s.no == null ? `<button class="link" data-act="take-free">prendre le ${free}</button>` : ''}</span>
    <label>Dans les carnets</label><span><label ${fc('in_carnets')}><input type="checkbox" data-song-field="in_carnets" ${s.in_carnets ? 'checked' : ''}></label>
      ${help('Synchronisé par défaut. Décocher quand le morceau sort des carnets officiels : il garde son numéro.')}</span>
    <label>Durée</label><span><input data-song-field="duration" value="${M.formatDuration(s.duration)}" placeholder="m:ss" size="7" ${fc('duration')}>
      ${help('Minutes et secondes, par exemple 3:45 ou 3\'45 (un nombre seul compte en minutes). Laisser vide si elle n’est pas connue.')}</span>
  </div>
  <h3>Parties (${s.parts.length})</h3>
  <table><thead><tr><th>Instrument</th><th>Voix</th><th>Version</th><th>Fichier</th><th></th></tr></thead><tbody>
  ${parts.map(p => {
    const i = s.parts.indexOf(p);
    const ok = S.fileMap.has(p.path);
    const pd = D.parts.get(p), bp = S.origin.get(p);
    const cc = k => pd instanceof Set && pd.has(k) ? `class="chg"${before(k === 'version' ? verName(bp[k]) : bp[k])}` : '';
    const fileNote = pd === 'added' ? '<span class="tag add">ajoutée</span> '
      : pd instanceof Set && pd.has('path') ? `<span class="tag chg"${before(bp.path)}>fichier changé</span> `
      : pd instanceof Set && pd.has('sha256') ? '<span class="tag chg">contenu modifié</span> ' : '';
    return `<tr class="clickable ${S.previewPath === p.path ? 'sel' : ''} ${pd === 'added' ? 'row-add' : pd ? 'row-chg' : ''}" data-preview="${esc(p.path)}">
      <td ${cc('instrument')}>${instrumentSelect(p.instrument, `data-part="${i}" data-field="instrument"`)}</td>
      <td ${cc('voice')}><input class="voice" data-part="${i}" data-field="voice" value="${esc(p.voice)}"></td>
      <td ${cc('version')}><select data-part="${i}" data-field="version">${versionOptions(p.version)}</select></td>
      <td class="file" title="${esc(p.path)}">${fileNote}${ok ? '' : '<span class="tag bad">manquant</span> '}${esc(M.basename(p.path))}</td>
      <td class="nowrap"><button class="link" data-act="dup-part" data-i="${i}" title="Utiliser ce PDF pour un autre instrument (ex. saxophone ténor et euphonium)">⧉</button>
        <button class="link danger" data-act="remove-part" data-i="${i}" title="Retirer cette partie (le PDF reste sur le disque)">✕</button></td></tr>`;
  }).join('')}
  ${D.removed.map(({ bp, j }) => `<tr class="row-del clickable" data-preview="${esc(bp.path)}" title="Retirée : disparaîtra à l’enregistrement">
      <td>${esc(bp.instrument)}</td><td>${esc(bp.voice)}</td><td>${esc(verName(bp.version))}</td>
      <td class="file"><span class="tag del">retirée</span> ${esc(M.basename(bp.path))}</td>
      <td><button class="link" data-act="restore-part" data-b="${j}" title="Rétablir cette partie">↺</button></td></tr>`).join('')}
  </tbody></table>
  ${missingInstr.length ? `<p class="mini muted">Aucune partie pour : ${missingInstr.map(esc).join(', ')}</p>` : ''}
  <h3>Ajouter une partie</h3>
  ${sameFolder.length ? `<p class="mini">PDF non classés dans le dossier de ce morceau ou ses sous-dossiers :</p>
    <table>${sameFolder.map(f => `<tr class="clickable" data-preview="${esc(f.path)}"><td class="file" title="${esc(f.path)}">${esc(inFolder && f.path.startsWith(inFolder + '/') ? f.path.slice(inFolder.length + 1) : M.basename(f.path))}</td>
    <td style="width:1%"><button data-act="add-file" data-path="${esc(f.path)}">Ajouter</button></td></tr>`).join('')}</table>` : ''}
  <div class="toolbar"><button data-act="browse" ${unassigned.length ? '' : 'disabled'}>${S.browse.open ? 'Fermer la liste' : 'Parcourir…'}</button>
    <span class="mini muted">${unassigned.length} PDF non classé(s) dans la bibliothèque</span></div>
  ${S.browse.open && unassigned.length ? `<div class="browser">
    <input id="br-q" class="wide" placeholder="Filtrer par nom de fichier ou de dossier" value="${esc(S.browse.q)}">
    <div id="br-list">${browserList(unassigned, inFolder)}</div></div>` : ''}
  <h3>Zone dangereuse</h3>
  <button class="danger" data-act="delete-song">Supprimer le morceau</button>
  ${help('Son numéro de carnet est retiré définitivement. Pour sortir un morceau des carnets, décocher plutôt « Dans les carnets ».')}`;
}

/** "?" button that shows a short explanation (on hover, or on click). */
const help = text => `<span class="help"><button type="button" class="help-btn" data-act="help" aria-label="Aide" aria-expanded="false">?</button><span class="help-pop" role="tooltip">${esc(text)}</span></span>`;

/** PDFs in the library folder that no part uses. */
function unassignedFiles() {
  const known = new Set(S.m.songs.flatMap(x => x.parts.map(p => p.path)));
  return S.files.filter(f => !known.has(f.path));
}

/** Folder-by-folder list of unclassified PDFs, filtered by the browse box. */
function browserList(unassigned, songDir) {
  const words = M.norm(S.browse.q).split(/\s+/).filter(Boolean);
  const hits = words.length ? unassigned.filter(f => { const n = M.norm(f.path); return words.every(w => n.includes(w)); }) : unassigned;
  if (!hits.length) return '<p class="mini muted">Aucun PDF ne correspond.</p>';
  const byDir = new Map();
  for (const f of hits) {
    const d = M.dirname(f.path);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }
  const dirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b, 'fr', { numeric: true }));
  const openAll = words.length && hits.length <= 200;
  return dirs.map(d => `<details data-dir="${esc(d)}" ${openAll || d === songDir || S.browse.dirs.has(d) ? 'open' : ''}>
    <summary>${esc(d || '(racine)')} <span class="muted mini">${byDir.get(d).length}</span></summary>
    <table>${byDir.get(d).sort((a, b) => a.path.localeCompare(b.path, 'fr', { numeric: true })).map(f =>
      `<tr class="clickable ${S.previewPath === f.path ? 'sel' : ''}" data-preview="${esc(f.path)}"><td class="file" title="${esc(f.path)}">${esc(M.basename(f.path))}</td>
      <td style="width:1%"><button data-act="add-file" data-path="${esc(f.path)}">Ajouter</button></td></tr>`).join('')}</table></details>`).join('');
}

async function addFileToSong(s, path) {
  if (!S.fileMap.has(path)) return toast('Ce PDF n’existe pas dans le dossier de la bibliothèque');
  if (S.m.songs.some(x => x.parts.some(p => p.path === path))) return toast('Ce PDF est déjà utilisé par une partie');
  if (S.busy) return;
  S.busy = true;
  let baked;
  try { baked = (await bakeFiles([path])).get(path); } finally { S.busy = false; }
  const g = M.guessPart(path, S.m);
  const f = S.fileMap.get(path);
  s.parts.push({ instrument: g.instrument, voice: g.voice, version: g.version, path, size: f.size, mtime: f.mtime, ...(baked && { sha256: baked.sha256 }) });
  if (g.instrument && !S.m.instruments.includes(g.instrument)) S.m.instruments.push(g.instrument);
  S.review.items = S.review.items.map(it => it.parts ? { ...it, parts: it.parts.filter(p => p.path !== path) } : it).filter(it => !it.parts || it.parts.length);
  touch(); preview(path); render();
}

// ----- By instrument tab (read only)

function renderByInstrument(v) {
  const B = S.byInstr;
  if (!S.m.instruments.includes(B.instrument)) B.instrument = S.m.instruments[0] ?? null;
  const groups = [...S.m.carnets.map(c => ({ id: c.id, name: c.name })), { id: '', name: 'Sans carnet' }];
  const songsOf = id => M.sortSongs(S.m, S.m.songs.filter(s => (s.carnet || '') === id));
  const has = s => s.parts.some(p => p.instrument === B.instrument);
  if (B.carnet === null || !groups.some(g => g.id === B.carnet)) B.carnet = groups.find(g => songsOf(g.id).length)?.id ?? '';
  const list = songsOf(B.carnet);
  const verName = id => S.m.versions.find(x => x.id === id)?.name || id;
  const carnetName = groups.find(g => g.id === B.carnet)?.name;
  let main = '';
  if (!B.instrument) main = '<p class="muted">Aucun instrument dans la bibliothèque.</p>';
  else if (!list.length) main = '<p class="muted">Aucun morceau dans ce carnet.</p>';
  else {
    const with_ = list.filter(has).length;
    main = `<p class="mini muted">${with_} morceau(x) sur ${list.length} ont une partie pour ${esc(B.instrument)}. ${S.readOnly ? 'Cliquer sur un titre pour voir le morceau.' : 'Lecture seule : cliquer sur un titre pour le modifier.'}</p>
    <table class="byinstr"><thead><tr><th>N°</th><th>Morceau</th><th>Voix</th><th>Version</th><th>Fichier</th></tr></thead>`;
    for (const s of list) {
      const parts = M.sortParts(S.m, s.parts.filter(p => p.instrument === B.instrument));
      const head = `<td class="no">${s.no ?? ''}</td>
        <td><button class="link" data-act="goto-song" data-id="${esc(s.id)}">${esc(s.title)}</button>${s.in_carnets ? '' : ' <span class="tag warn">retiré des carnets</span>'}</td>`;
      if (!parts.length) { main += `<tbody class="song none"><tr>${head}<td colspan="3" class="muted mini">aucune partie</td></tr></tbody>`; continue; }
      main += `<tbody class="song">` + parts.map((p, i) => {
        const ok = S.fileMap.has(p.path);
        return `<tr class="clickable ${S.previewPath === p.path ? 'sel' : ''}" data-preview="${esc(p.path)}">
          ${i === 0 ? head.replace(/<td/g, `<td rowspan="${parts.length}"`) : ''}
          <td>${esc(p.voice || '—')}</td><td>${esc(verName(p.version))}</td>
          <td class="file" title="${esc(p.path)}">${ok ? '' : '<span class="tag bad">manquant</span> '}${esc(M.basename(p.path))}</td></tr>`;
      }).join('') + `</tbody>`;
    }
    main += '</table>';
  }
  v.innerHTML = `<div class="songs"><div class="songlist"><div class="filters">
    <label class="mini muted" for="bi-instr">Instrument</label>
    <select id="bi-instr">${S.m.instruments.map(i => `<option value="${esc(i)}" ${i === B.instrument ? 'selected' : ''}>${esc(i)}</option>`).join('')}</select></div>
    <ul>${groups.map(g => {
      const ss = songsOf(g.id);
      if (!ss.length && g.id === '') return '';
      return `<li data-act="bi-carnet" data-c="${esc(g.id)}" class="${g.id === B.carnet ? 'sel' : ''}">
        <span class="t">${esc(g.name)}</span><span class="spacer"></span>
        <span class="muted mini" title="morceaux avec une partie pour cet instrument / morceaux du carnet">${ss.filter(has).length}/${ss.length}</span></li>`;
    }).join('')}</ul></div>
    <div class="splitter" data-split="list" title="Glisser pour redimensionner (double-clic : taille d’origine)"></div>
    <div class="editor"><h2>${esc(B.instrument || '')} · ${esc(carnetName || '')}</h2>${main}</div></div>`;
}

// ----- Review tab

function renderReview(v) {
  const items = S.review.items;
  const counts = {};
  items.forEach(it => (counts[it.type] = (counts[it.type] || 0) + 1));
  const label = { relink: 'déplacé(s) ou renommé(s)', changed: 'modifié(s)', missing: 'manquant(s)', add_parts: 'nouvelles parties de morceaux connus', new_song: 'nouveaux morceaux' };
  let html = `<div class="pad"><div class="toolbar"><h2 style="margin:0">À vérifier</h2>
    <span class="muted">${S.review.scanned_at ? 'dernière analyse le ' + new Date(S.review.scanned_at).toLocaleString('fr-FR') : 'jamais analysé'}</span>
    <span class="spacer"></span>
    ${counts.relink ? `<button data-act="accept-type" data-type="relink">Accepter tous les déplacements (${counts.relink})</button>` : ''}
    ${counts.new_song ? `<button data-act="accept-type" data-type="new_song">Accepter tous les nouveaux morceaux (${counts.new_song})</button>` : ''}
    ${S.review.ignored?.length ? `<button data-act="unignore">Ne plus ignorer ${S.review.ignored.length} fichier(s)</button>` : ''}
    </div>
    <p class="mini muted">${Object.entries(counts).map(([k, n]) => `${n} ${label[k]}`).join(' · ') || 'Rien à vérifier. Utiliser « Analyser le dossier » après avoir ajouté des PDF.'}
    ${items.length ? ' · Rien n’entre dans la bibliothèque sans être accepté. Penser à enregistrer.' : ''}</p>`;
  for (const it of items) html += `<div data-card="${esc(it.id)}">${reviewCard(it)}</div>`;
  v.innerHTML = html + '</div>';
}

function reviewPartsTable(it) {
  return `<table><thead><tr><th></th><th>Instrument</th><th>Voix</th><th>Version</th><th>Fichier</th></tr></thead><tbody>
  ${it.parts.map((p, i) => `<tr class="clickable ${S.previewPath === p.path ? 'sel' : ''}" data-preview="${esc(p.path)}">
    <td style="width:1%"><input type="checkbox" data-rv="${it.id}" data-rp="${i}" data-field="include" ${p.include ? 'checked' : ''}></td>
    <td>${instrumentSelect(p.instrument, `data-rv="${it.id}" data-rp="${i}" data-field="instrument"`)}</td>
    <td><input class="voice" data-rv="${it.id}" data-rp="${i}" data-field="voice" value="${esc(p.voice)}"></td>
    <td><select data-rv="${it.id}" data-rp="${i}" data-field="version">${versionOptions(p.version)}</select></td>
    <td class="file" title="${esc(p.path)}">${esc(M.basename(p.path))}</td></tr>`).join('')}</tbody></table>`;
}

function reviewCard(it) {
  const s = it.song_id ? song(it.song_id) : null;
  const sTitle = s ? `<button class="link" data-act="goto-song" data-id="${esc(s.id)}">${esc(s.title)}</button>` : esc(it.song_id);
  switch (it.type) {
    case 'relink':
      return `<div class="card"><div class="kind">Déplacé ou renommé · ${esc(it.reason)}</div>
        <div>${sTitle}</div>
        <div class="mini"><button class="link" data-preview="${esc(it.from)}">${esc(it.from)}</button> (disparu)<br>→ <button class="link" data-preview="${esc(it.to)}">${esc(it.to)}</button></div>
        <div class="actions"><button class="primary" data-act="accept" data-id="${it.id}">Utiliser le nouveau fichier</button>
        <button data-act="dismiss" data-id="${it.id}">Ce n’est pas la même partie</button></div></div>`;
    case 'changed':
      return `<div class="card"><div class="kind">Contenu modifié</div><div>${sTitle}</div>
        <div class="mini"><button class="link" data-preview="${esc(it.path)}">${esc(it.path)}</button></div>
        <div class="actions"><button class="primary" data-act="accept" data-id="${it.id}">Accepter le nouveau contenu</button>
        <span class="mini muted">les tablettes le retéléchargeront à la prochaine mise à jour</span></div></div>`;
    case 'missing':
      return `<div class="card"><div class="kind">Absent du disque</div><div>${sTitle}</div>
        <div class="mini muted">${esc(it.path)}</div>
        <div class="actions"><button class="danger" data-act="accept" data-id="${it.id}">Retirer cette partie</button>
        <button data-act="dismiss" data-id="${it.id}">La garder (ex. pas synchronisé sur cet ordinateur)</button></div></div>`;
    case 'add_parts':
      return `<div class="card"><div class="kind">Nouveaux fichiers dans le dossier d’un morceau connu</div>
        <div>${sTitle} <span class="mini muted">${esc(it.folder)}</span></div>${reviewPartsTable(it)}
        <div class="actions"><button class="primary" data-act="accept" data-id="${it.id}">Ajouter les parties cochées</button>
        <button data-act="ignore" data-id="${it.id}">Ignorer ces fichiers</button></div></div>`;
    case 'new_song': {
      const known = carnet(it.carnet);
      const extra = !known && it.carnet ? `<option value="${esc(it.carnet)}" selected>nouveau carnet : ${esc(it.carnetName)}</option>` : '';
      const used = known && it.no != null ? M.usedNumbers(S.m, it.carnet) : new Map();
      const clash = used.has(it.no) ? `<span class="tag bad">numéro pris par ${esc(used.get(it.no).title)}</span>` :
        known?.retired.includes(it.no) ? '<span class="tag bad">numéro retiré</span>' : '';
      const dup = S.m.songs.find(x => M.norm(x.title) === M.norm(it.title));
      return `<div class="card"><div class="kind">Nouveau morceau · ${esc(it.folder)}</div>
        <div class="row">Titre <input data-rv="${it.id}" data-field="title" value="${esc(it.title)}" size="32">
          Carnet <select data-rv="${it.id}" data-field="carnet">${carnetOptions(it.carnet, extra)}</select>
          N° <input type="number" min="1" data-rv="${it.id}" data-field="no" value="${it.no ?? ''}"> ${clash}
          <label><input type="checkbox" data-rv="${it.id}" data-field="in_carnets" ${it.in_carnets ? 'checked' : ''}> dans les carnets</label></div>
        ${dup ? `<div class="note mini">Un morceau « ${esc(dup.title)} » existe déjà. <button class="link" data-act="merge" data-id="${it.id}" data-song="${esc(dup.id)}">Ajouter plutôt ces fichiers à ce morceau</button></div>` : ''}
        ${reviewPartsTable(it)}
        <div class="actions"><button class="primary" data-act="accept" data-id="${it.id}">Créer le morceau</button>
        <button data-act="ignore" data-id="${it.id}">Ignorer ces fichiers</button></div></div>`;
    }
  }
  return '';
}

function partFromProposal(p) {
  return { instrument: p.instrument.trim(), voice: String(p.voice).trim(), version: p.version, path: p.path, size: p.size, mtime: p.mtime, ...(p.sha256 && { sha256: p.sha256 }) };
}

// ----- Baking annotations at import
// Android's PDF renderer does not draw annotations (notes, drawings added in a PDF editor), so every PDF
// that enters the library has them drawn into its pages first (js/bake.js). The file is rewritten in the
// library folder; the original is kept under .authoring/originals/. A PDF without annotations is not touched.

/** Bake these library PDFs. Returns Map path -> {size, mtime, sha256} of the files rewritten, and in its
 *  `note` what to tell the user (shown unless quiet). A file that cannot be baked is left as it is: it still
 *  enters the library. */
async function bakeFiles(paths, quiet = false) {
  const done = new Map(), errors = [];
  paths = [...new Set(paths)].filter(p => S.fileMap.has(p));
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i], f = S.fileMap.get(path);
    status(`Recherche d’annotations ${i + 1}/${paths.length}…`);
    try {
      const r = await bakeAnnotations(await storage.readPdf(path, { cache: 'no-store' }));
      if (!r) continue;
      const w = await storage.putPdf(path, r.bytes, f);
      Object.assign(f, { size: w.size, mtime: w.mtime });
      S.baked.add(path);
      S.history.originals = null;   // the History tab reloads its list
      done.set(path, { size: w.size, mtime: w.mtime, sha256: w.sha256 });
    } catch (e) { errors.push(`${M.basename(path)} : ${e.message}`); }
  }
  status('');
  done.note = [
    done.size ? `annotations intégrées dans ${done.size} PDF (originaux gardés dans .authoring/originals/)` : '',
    errors.length ? `annotations non intégrées, PDF gardé tel quel — ${errors.join(' · ')}` : '',
  ].filter(Boolean).join(' · ');
  if (done.note && !quiet) toast(done.note[0].toUpperCase() + done.note.slice(1), errors.length ? 10000 : 6000);
  return done;
}

/** Bake the PDFs that accepting these review items brings into the library (new or changed files).
 *  Returns what to tell the user, or ''. */
async function bakeItems(items, quiet = false) {
  const paths = items.flatMap(it => it.type === 'changed' ? [it.path]
    : it.type === 'new_song' || it.type === 'add_parts' ? it.parts.filter(p => p.include).map(p => p.path) : []);
  if (!paths.length) return '';
  const done = await bakeFiles(paths, quiet);
  for (const it of items) {
    if (it.type === 'changed' && done.has(it.path)) Object.assign(it, done.get(it.path));
    for (const p of it.parts || []) if (done.has(p.path)) Object.assign(p, done.get(p.path));
  }
  return done.note;
}

function ensureInstruments(parts) {
  for (const p of parts) if (p.instrument && !S.m.instruments.includes(p.instrument)) S.m.instruments.push(p.instrument);
}

/** Apply one review item to the manifest. Returns an error string or null. */
function acceptItem(it) {
  const s = it.song_id ? song(it.song_id) : null;
  switch (it.type) {
    case 'relink': {
      const ps = s?.parts.filter(p => p.path === it.from) || [];   // several parts can share one PDF
      if (!ps.length) return 'partie introuvable';
      for (const p of ps) Object.assign(p, { path: it.to, sha256: it.sha256, size: it.size, mtime: it.mtime });
      return null;
    }
    case 'changed': {
      for (const p of s?.parts.filter(p => p.path === it.path) || []) Object.assign(p, { sha256: it.sha256, size: it.size, mtime: it.mtime });
      return null;
    }
    case 'missing':
      if (s) s.parts = s.parts.filter(p => p.path !== it.path);
      return null;
    case 'add_parts': {
      const parts = it.parts.filter(p => p.include);
      if (parts.some(p => !p.instrument.trim())) return 'chaque partie cochée doit avoir un instrument';
      s.parts.push(...parts.map(partFromProposal));
      ensureInstruments(parts);
      ignoreRest(it);
      return null;
    }
    case 'new_song': {
      const parts = it.parts.filter(p => p.include);
      if (!it.title.trim()) return 'titre manquant';
      if (!parts.length) return 'aucune partie cochée';
      if (parts.some(p => !p.instrument.trim())) return 'chaque partie cochée doit avoir un instrument';
      if (it.carnet && !carnet(it.carnet)) S.m.carnets.push({ id: it.carnet, name: it.carnetName || M.humanize(it.carnet), folder: it.carnetFolder || '', retired: [] });
      const c = carnet(it.carnet);
      const no = it.no === '' || it.no == null ? null : Number(it.no);
      if (c && no != null && (M.usedNumbers(S.m, c.id).has(no) || c.retired.includes(no))) return `le numéro ${no} n’est pas libre dans ${c.name}`;
      const id = M.uniqueId(M.slug(it.title, 'song'), new Set(S.m.songs.map(x => x.id)));
      S.m.songs.push({ id, title: it.title.trim(), carnet: it.carnet || null, no, in_carnets: !!it.in_carnets, parts: parts.map(partFromProposal) });
      ensureInstruments(parts);
      ignoreRest(it);
      return null;
    }
  }
  return 'élément inconnu';
}

function ignoreRest(it) {
  // Unticked files stay out of future scans until un-ignored.
  const rest = it.parts.filter(p => !p.include).map(p => p.path);
  S.review.ignored = [...new Set([...(S.review.ignored || []), ...rest])];
}

// ----- Carnets & lists tab

// Set list totals, computed on screen only (never stored): a song with no duration counts as 3 minutes and the
// totals are then shown as estimates; the second total adds 1 minute between two songs.
const GUESS_DURATION = 180;
const GAP_DURATION = 60;

function setlistTotal(sl) {
  const n = sl.songs.length;
  if (!n) return '';
  const missing = sl.songs.filter(id => song(id)?.duration == null).length;
  const music = sl.songs.reduce((t, id) => t + (song(id)?.duration ?? GUESS_DURATION), 0);
  const est = missing ? '≈ ' : '';
  return `<p class="mini" style="margin:6px 0">Durée des morceaux : <strong>${est}${M.formatDuration(music)}</strong>
    · avec ${M.formatDuration(GAP_DURATION)} entre les morceaux : <strong>${est}${M.formatDuration(music + (n - 1) * GAP_DURATION)}</strong>
    ${missing ? `<br><span class="muted">Estimées : ${missing} morceau${missing > 1 ? 'x' : ''} sans durée, compté${missing > 1 ? 's' : ''} ${M.formatDuration(GUESS_DURATION)}.</span>` : ''}</p>`;
}

/** Songs matching the set list search box (all when empty): title, id, number, or carnet + number ("rose 18"). */
function setlistMatches() {
  const q = M.norm(S.slq);
  return M.sortSongs(S.m, S.m.songs.filter(s => !q || M.norm(s.title).includes(q) || M.norm(s.id).includes(q) || String(s.no) === q
    || (s.carnet && s.no != null && M.norm(`${carnetLabel(s.carnet)} ${s.no}`).startsWith(q))));
}

/** Every song, or those matching the search box; click one to add it (Enter: the first, when searching). */
function setlistResults(sl) {
  const list = setlistMatches(), searching = !!M.norm(S.slq);
  if (!list.length) return '<li class="muted mini">Aucun morceau trouvé</li>';
  return list.map((s, i) => `<li class="${searching && i === 0 ? 'first' : ''}"><button class="link" data-act="sl-add" data-sid="${esc(s.id)}" ${searching && i === 0 ? 'title="Entrée pour l’ajouter"' : ''}>
      ${esc((s.no != null ? carnetLabel(s.carnet) + ' ' + s.no + ' · ' : '') + s.title)}</button>
      ${sl.songs.includes(s.id) ? '<span class="mini muted">déjà dans le programme</span>' : ''}</li>`).join('');
}

/** Add a song to the selected set list, then empty the search box, ready for the next one. */
function setlistAdd(id) {
  const sl = S.m.setlists.find(x => x.id === S.setlistId);
  if (!sl || !id) return;
  sl.songs.push(id);
  S.slq = '';
  touch(); render();
  $('#sl-q')?.focus();
}

function renderLibrary(v) {
  const count = id => S.m.songs.filter(s => s.carnet === id).length;
  const instrUse = i => S.m.songs.reduce((n, s) => n + s.parts.filter(p => p.instrument === i).length, 0);
  const verUse = id => S.m.songs.reduce((n, s) => n + s.parts.filter(p => p.version === id).length, 0);
  const sl = S.m.setlists.find(x => x.id === S.setlistId);
  const errs = M.validate(S.m);
  v.innerHTML = `<div class="pad">
  <h2>Bibliothèque</h2>
  <div class="form"><label>Version</label><span><input type="number" min="0" id="lib-version" value="${S.m.version}">
    <span class="mini muted">augmente de un à chaque enregistrement qui modifie le catalogue</span></span>
    <label>Dernière mise à jour</label><span>${esc(S.m.date)}</span></div>
  ${errs.length ? `<div class="errors"><strong>${errs.length} problème(s)</strong><ul>${errs.slice(0, 30).map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
  <div class="cols">
  <div><h3>Carnets</h3>
    <table><thead><tr><th>Nom</th><th>Dossier</th><th title="Numéros des morceaux supprimés, jamais redonnés">Numéros retirés</th><th>Morceaux</th><th></th></tr></thead><tbody>
    ${S.m.carnets.map((c, i) => `<tr><td><input data-carnet="${i}" data-field="name" value="${esc(c.name)}"></td>
      <td><input data-carnet="${i}" data-field="folder" value="${esc(c.folder)}" size="8"></td>
      <td><input data-carnet="${i}" data-field="retired" value="${esc(c.retired.join(', '))}" size="8"></td>
      <td>${count(c.id)}</td>
      <td style="white-space:nowrap"><button class="link" data-act="move" data-list="carnets" data-i="${i}" data-d="-1">↑</button><button class="link" data-act="move" data-list="carnets" data-i="${i}" data-d="1">↓</button>
      ${count(c.id) ? '' : `<button class="link danger" data-act="del" data-list="carnets" data-i="${i}">✕</button>`}</td></tr>`).join('')}
    </tbody></table>
    <div class="toolbar" style="margin-top:6px"><input id="new-carnet" placeholder="Nom du nouveau carnet"><button data-act="add-carnet">Ajouter</button></div>
  </div>
  <div><h3>Instruments</h3>
    <table><tbody>${S.m.instruments.map((x, i) => `<tr><td><input data-instr="${i}" value="${esc(x)}"></td><td class="muted mini">${instrUse(x)} partie(s)</td>
      <td style="white-space:nowrap"><button class="link" data-act="move" data-list="instruments" data-i="${i}" data-d="-1">↑</button><button class="link" data-act="move" data-list="instruments" data-i="${i}" data-d="1">↓</button>
      ${instrUse(x) ? '' : `<button class="link danger" data-act="del" data-list="instruments" data-i="${i}">✕</button>`}</td></tr>`).join('')}</tbody></table>
    <div class="toolbar" style="margin-top:6px"><input id="new-instr" placeholder="Nouvel instrument"><button data-act="add-instr">Ajouter</button></div>
    <p class="mini muted">Renommer un instrument le renomme dans toutes les parties. L’ordre est celui affiché sur les tablettes.</p>
  </div>
  <div><h3>Versions</h3>
    <table><tbody>${S.m.versions.map((x, i) => `<tr><td><input data-ver="${i}" value="${esc(x.name)}"></td><td class="mini muted">${esc(x.id)} · ${verUse(x.id)} partie(s)${i === 0 ? ' · par défaut' : ''}</td>
      <td>${verUse(x.id) || i === 0 ? '' : `<button class="link danger" data-act="del" data-list="versions" data-i="${i}">✕</button>`}</td></tr>`).join('')}</tbody></table>
    <div class="toolbar" style="margin-top:6px"><input id="new-ver" placeholder="Nouvelle version (ex. Gros caractères)"><button data-act="add-ver">Ajouter</button></div>
  </div>
  <div><h3>Programmes</h3>
    <p class="mini muted">Facultatif : programmes publiés avec la bibliothèque. Les tablettes peuvent aussi créer les leurs.</p>
    <div class="toolbar"><select id="sl-pick"><option value="">— choisir —</option>${S.m.setlists.map(x => `<option value="${esc(x.id)}" ${x.id === S.setlistId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <input id="new-sl" placeholder="Nouveau programme"><button data-act="add-sl">Ajouter</button></div>
    ${sl ? `<div class="toolbar"><input id="sl-name" value="${esc(sl.name)}"><button class="link danger" data-act="del-sl">supprimer le programme</button></div>
      ${setlistTotal(sl)}
      <table><tbody>${sl.songs.map((id, i) => `<tr><td class="muted">${i + 1}</td><td>${esc(song(id)?.title || id)}</td>
        <td class="mini ${song(id)?.duration != null ? '' : 'muted'}" style="white-space:nowrap" ${song(id)?.duration != null ? '' : `title="Durée inconnue : ${M.formatDuration(GUESS_DURATION)} comptées"`}>${song(id)?.duration != null ? M.formatDuration(song(id).duration) : `~${M.formatDuration(GUESS_DURATION)}`}</td>
        <td style="white-space:nowrap"><button class="link" data-act="sl-move" data-i="${i}" data-d="-1">↑</button><button class="link" data-act="sl-move" data-i="${i}" data-d="1">↓</button>
        <button class="link danger" data-act="sl-del" data-i="${i}">✕</button></td></tr>`).join('')}</tbody></table>
      <details id="sl-add-box" class="sl-search" ${S.slOpen ? 'open' : ''}><summary>Ajouter des morceaux</summary>
      <p class="mini muted" style="margin:4px 0 2px">Cliquer sur un morceau pour l’ajouter :</p>
      <input id="sl-q" type="search" placeholder="Filtrer : titre, numéro, « rose 18 »" value="${esc(S.slq)}" autocomplete="off">
      <ul id="sl-results">${setlistResults(sl)}</ul></details>` : ''}
  </div>
  </div>
  <h3>Importer un projet V1</h3>
  <p class="mini muted">Convertit un <code>.library.json</code> du dbMaker de bureau (livres → carnet + numéro, toutes les parties en noir &amp; blanc).
  ${S.m.songs.length ? '<strong>Cela remplace le catalogue actuel.</strong>' : ''}</p>
  <input type="file" id="v1-file" accept=".json,application/json">
  </div>`;
}

// ----- History tab
// Every save adds to .authoring/history.json what it changed, in words (M.manifestChanges). The first time,
// the history is rebuilt from the backups of manifest.json (.authoring/backups/, the last 30 saves).
// The tab also lists the PDFs kept in .authoring/originals/ when their annotations were baked, to clean them up.

const stampNow = () => { const d = new Date(), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };
// manifest-20261201-230848.json: the copy made when the save of 2026-12-01 23:08 replaced it.
const backupStamp = n => n.replace(/^manifest-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)\d\d\.json$/, '$1-$2-$3 $4:$5');

/** History entries from the backups: each backup to the next one, the last one to manifest.json on disk. */
async function rebuildHistory() {
  const names = await storage.backups();
  const states = [];
  for (const n of names) {
    status(`Reconstitution de l’historique ${states.length + 1}/${names.length}…`);
    const m = await storage.peekJson(`.authoring/backups/${n}`);
    if (m) states.push({ n, m });
  }
  status('');
  const disk = await storage.peekJson('manifest.json');
  if (disk) states.push({ n: null, m: disk });
  const entries = [];
  for (let i = 0; i + 1 < states.length; i++) {
    const groups = M.manifestChanges(states[i].m, states[i + 1].m);
    if (groups.length) entries.push({ date: backupStamp(states[i].n), version: states[i + 1].m.version, groups, rebuilt: true });
  }
  return entries;
}

/** After a save: add what it changed to the history file (created from the backups the first time). */
async function recordHistory(groups) {
  let h = await storage.readJson(HISTORY_FILE);
  const entry = { date: stampNow(), version: S.m.version, groups };
  if (!h) {
    // First time: rebuilt from the backups, which already include this save; its entry is replaced by the
    // one made here (local time, and which PDFs were baked).
    h = { format: 1, entries: await rebuildHistory() };
    const last = h.entries[h.entries.length - 1];
    if (groups.length && last?.version === S.m.version) h.entries[h.entries.length - 1] = entry;
  } else if (groups.length) h.entries.push(entry);
  else return;
  await storage.writeJson(HISTORY_FILE, h);
  Object.assign(S.history, { entries: h.entries, rebuilt: false });
}

async function loadHistory() {
  const H = S.history;
  H.loading = true;
  try {
    if (H.entries == null) {
      const h = await storage.peekJson(HISTORY_FILE);
      H.rebuilt = !h;
      H.entries = h ? h.entries : await rebuildHistory();
    }
    if (H.originals == null) {
      H.originals = await storage.originals();
      const have = new Set(H.originals.map(f => f.path));
      H.sel = new Set([...H.sel].filter(p => have.has(p)));
    }
  } catch (e) { H.error = e.message; }
  finally { H.loading = false; if (S.tab === 'history') render(); }
}

const fmtDate = t => { const d = new Date(t * 1000), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
/** Library path of the PDF an original was kept for (a dated copy ends in .YYYYMMDD-HHMMSS.pdf). */
const originalOf = p => p.replace(/\.\d{8}-\d{6}(\.pdf)$/i, '$1');

function historyGroups(groups) {
  return `<ul>${groups.map(g => `<li><strong>${esc(g.label)}</strong><ul>${g.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul></li>`).join('')}</ul>`;
}

function historySummary(groups) {
  const songs = groups.filter(g => !g.lib).length, lib = groups.some(g => g.lib);
  const first = groups[0];
  const more = groups.reduce((n, g) => n + g.lines.length, 0) - 1;
  return [songs ? `${songs} morceau${songs > 1 ? 'x' : ''}` : '', lib ? 'bibliothèque' : ''].filter(Boolean).join(' + ')
    + ` · ${first.label} : ${first.lines[0]}` + (more > 0 ? ` (+${more})` : '');
}

function renderHistory(v) {
  const H = S.history;
  if ((H.entries == null || H.originals == null) && !H.loading && !H.error) loadHistory();
  const pending = S.dirty && S.base ? M.manifestChanges(S.base, S.m, { baked: S.baked }) : [];
  const entries = [...(H.entries || [])].reverse();
  const files = H.originals || [];
  const total = files.reduce((n, f) => n + f.size, 0);
  const selSize = files.filter(f => H.sel.has(f.path)).reduce((n, f) => n + f.size, 0);
  const oldest = entries.length ? entries[entries.length - 1].date : '';
  v.innerHTML = `<div class="pad">
  <h2>Historique</h2>
  ${H.error ? `<div class="errors">Impossible de lire l’historique : ${esc(H.error)}</div>` : ''}
  ${pending.length ? `<details class="card hist-entry" open><summary><strong>Non enregistré</strong> · ${esc(historySummary(pending))}</summary>${historyGroups(pending)}</details>` : ''}
  <h3>Enregistrements</h3>
  ${H.entries == null ? '<p class="muted">Chargement…</p>' : `
  <p class="mini muted">${entries.length} enregistrement(s) qui ont modifié la bibliothèque${oldest ? `, depuis le ${esc(oldest)}` : ''}.
    ${H.rebuilt ? 'Reconstitué à partir des sauvegardes du manifeste (les 30 derniers enregistrements au plus) ; il sera conservé à partir du prochain enregistrement.' : ''}
    ${entries.some(e => e.rebuilt) ? 'Les heures des enregistrements reconstitués sont celles du serveur.' : ''}</p>
  ${entries.map((e, i) => `<details class="card hist-entry" ${i === 0 ? 'open' : ''}><summary><strong>${esc(e.date)}</strong> · version ${esc(e.version)} · ${esc(historySummary(e.groups))}</summary>
    ${historyGroups(e.groups)}</details>`).join('')}`}
  <h3>PDF originaux mis de côté</h3>
  <p class="mini muted">Quand un PDF importé contient des annotations, elles sont intégrées à ses pages et le fichier d’origine est gardé
    dans <code>.authoring/originals/</code>. Le supprimer ne change pas le PDF de la bibliothèque.</p>
  ${H.originals == null ? '<p class="muted">Chargement…</p>' : !files.length ? '<p class="muted">Aucun.</p>' : `
  <div class="toolbar"><span>${files.length} fichier(s) · ${fmtSize(total)}</span>
    <span class="mini">Sélectionner :</span>
    <button class="link" data-act="orig-sel" data-days="180">plus de 6 mois</button>
    <button class="link" data-act="orig-sel" data-days="30">plus d’un mois</button>
    <button class="link" data-act="orig-sel" data-days="0">tous</button>
    <button class="link" data-act="orig-sel" data-days="-1">aucun</button>
    <button class="danger" data-act="orig-del" ${H.sel.size ? '' : 'disabled'}>Supprimer la sélection${H.sel.size ? ` (${H.sel.size} · ${fmtSize(selSize)})` : ''}</button></div>
  <table><thead><tr><th></th><th>Original</th><th>PDF actuel</th><th>Mis de côté le</th><th>Taille</th></tr></thead><tbody>
  ${files.map(f => {
    const cur = originalOf(f.path), orig = ORIGINALS_DIR + f.path;
    return `<tr class="${S.previewPath === orig ? 'sel' : ''}"><td style="width:1%"><input type="checkbox" data-orig="${esc(f.path)}" ${H.sel.has(f.path) ? 'checked' : ''}></td>
      <td class="file"><button class="link" data-preview="${esc(orig)}" title="${esc(f.path)}">${esc(M.basename(f.path))}</button></td>
      <td class="file">${S.fileMap.has(cur) ? `<button class="link" data-preview="${esc(cur)}" title="${esc(cur)}">${esc(M.dirname(cur))}</button>` : `<span class="muted">${esc(cur)} (n’existe plus)</span>`}</td>
      <td>${fmtDate(f.mtime)}</td><td>${fmtSize(f.size)}</td></tr>`;
  }).join('')}</tbody></table>`}
  </div>`;
}

// ----- Export tab

// Export selection: null = everything (also what is added later), else the list of ticked values.
const ex = { carnets: null, instruments: null, versions: null, notInCarnets: false };
const exValues = group => group === 'carnets' ? [...S.m.carnets.map(c => c.id), '']
  : group === 'instruments' ? [...S.m.instruments] : S.m.versions.map(v => v.id);
// Values a header box ("Tous les …") ticks: for carnets, the real carnets only, not "Morceaux sans carnet".
const exHeaderValues = group => group === 'carnets' ? S.m.carnets.map(c => c.id) : exValues(group);
const exSelected = group => ex[group] ?? exValues(group);
function exSet(group, vals) { ex[group] = vals.length === exValues(group).length ? null : vals; }

function exportOpts() {
  return {
    carnets: ex.carnets ? new Set(ex.carnets) : null,
    instruments: ex.instruments ? new Set(ex.instruments) : null,
    versions: ex.versions ? new Set(ex.versions) : null,
    notInCarnets: ex.notInCarnets, fullCatalogue: true,   // the manifest always lists the whole catalogue
  };
}

const fmtSize = b => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} ko`
  : `${(b / (b < 1e9 ? 1e6 : 1e9)).toLocaleString('fr', { maximumFractionDigits: 1 })} ${b < 1e9 ? 'Mo' : 'Go'}`;

function renderExport(v) {
  const errs = M.validate(S.m);
  const { manifest, files } = M.buildExport(S.m, exportOpts());
  const missing = files.filter(f => !S.fileMap.has(f.path));
  // The ZIP is stored, not compressed (PDFs barely compress): its size is the files' size, plus a little.
  const bytes = files.reduce((n, f) => n + (S.fileMap.get(f.path)?.size || 0), 0) + JSON.stringify(manifest, null, 1).length;
  const box = (group, val, label, list) =>
    `<label><input type="checkbox" data-ex="${group}" value="${esc(val)}" ${!list || list.includes(val) ? 'checked' : ''}> ${esc(label)}</label>`;
  const allBox = (group, label) => {
    const sel = exSelected(group), n = exHeaderValues(group).filter(x => sel.includes(x)).length;
    return `<h3><label><input type="checkbox" data-ex-all="${group}" ${n === exHeaderValues(group).length ? 'checked' : ''} data-some="${n > 0 && n < exHeaderValues(group).length ? 1 : ''}"> ${label}</label></h3>`;
  };
  v.innerHTML = `<div class="pad"><h2>Exporter</h2>
  ${S.dirty ? '<div class="note">Modifications non enregistrées : l’export utilise ce qui est affiché, mais enregistrer d’abord pour que le numéro de version soit juste.</div>' : ''}
  ${errs.length ? `<div class="errors">${errs.length} problème(s) à corriger d’abord (voir Carnets &amp; programmes).</div>` : ''}
  <div class="cols">
    <div class="checks">${allBox('carnets', 'Tous les carnets')}<div class="sub">${S.m.carnets.map(c => box('carnets', c.id, c.name, ex.carnets)).join('')}</div>
      <div style="margin-top:6px">${box('carnets', '', 'Morceaux sans carnet', ex.carnets)}</div>
      <label><input type="checkbox" id="ex-dropped" ${ex.notInCarnets ? 'checked' : ''}> aussi les morceaux retirés des carnets</label></div>
    <div class="checks">${allBox('instruments', 'Tous les instruments')}<div class="sub">${S.m.instruments.map(i => box('instruments', i, i, ex.instruments)).join('')}</div></div>
    <div class="checks"><h3>Versions</h3>${S.m.versions.map(x => box('versions', x.id, x.name, ex.versions)).join('')}</div>
  </div>
  <h3>Résultat</h3>
  <p class="mini muted">Le manifeste contient toujours tout le catalogue. La sélection choisit seulement les PDF mis dans le ZIP : les autres parties apparaissent grisées sur les tablettes.</p>
  <p>${manifest.songs.length} morceaux dans le manifeste (catalogue complet), ${files.length} PDF dans le ZIP (${fmtSize(bytes)})${missing.length ? `, <span class="tag bad">${missing.length} absent(s) du disque</span>` : ''}.</p>
  <div class="toolbar"><button class="primary" data-act="zip" ${errs.length || !files.length ? 'disabled' : ''}>Télécharger le ZIP</button>
    <button data-act="manifest-only" ${errs.length ? 'disabled' : ''}>Télécharger seulement manifest.json</button>
    <progress id="ex-progress" value="0" max="1" hidden></progress> <span id="ex-msg" class="mini muted"></span></div>
  </div>`;
  // Header boxes show "some" when only part of the group is ticked.
  v.querySelectorAll('[data-ex-all]').forEach(b => { b.indeterminate = !!b.dataset.some; });
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/** songId: pack only that song's parts (the manifest is still the whole catalogue). */
async function exportZip(manifestOnly, songId) {
  if (S.busy) return;
  if (songId) {
    const errs = M.validate(S.m);
    if (errs.length) { toast(`${errs.length} problème(s) à corriger avant l’export (voir Carnets & programmes).`, 6000); return; }
  }
  S.busy = true;
  try {
    if (!S.readOnly) await fillHashes();
    const { manifest, files } = M.buildExport(S.m, songId ? { fullCatalogue: true, songId } : exportOpts());
    const json = JSON.stringify(manifest, null, 1);
    const stamp = `v${S.m.version}-${S.m.date}`;
    if (manifestOnly) { download(new Blob([json], { type: 'application/json' }), `manifest-${stamp}.json`); return; }
    const zip = new ZipWriter();
    zip.add('manifest.json', json);
    // Progress shows on the export tab; a song export just reports in the status bar.
    const prog = $('#ex-progress'), msg = $('#ex-msg');
    const report = t => (msg ? (msg.textContent = t) : status(t));
    if (prog) { prog.hidden = false; prog.max = files.length; }
    let skipped = 0;
    for (let i = 0; i < files.length; i++) {
      if (!S.fileMap.has(files[i].path)) { skipped++; continue; }
      zip.add(files[i].path, await storage.readPdf(files[i].path));
      if (prog) prog.value = i + 1;
      report(`${i + 1}/${files.length}`);
    }
    download(zip.blob(), songId ? `partEB-${M.slug(songId, 'song')}-${stamp}.zip` : `partEB-library-${stamp}.zip`);
    report(`Terminé : ${files.length - skipped} PDF` + (skipped ? `, ${skipped} manquant(s) ignoré(s)` : ''));
  } catch (e) { toast('Échec de l’export : ' + e.message, 8000); }
  finally { S.busy = false; }
}

// ---------------------------------------------------------------- events

document.addEventListener('click', async e => {
  const sum = e.target.closest('details[data-dir] > summary');
  if (sum) {   // remember which folders are open in the PDF browser
    const det = sum.parentElement, d = det.dataset.dir;
    det.open ? S.browse.dirs.delete(d) : S.browse.dirs.add(d);
    return;
  }
  document.querySelectorAll('.help.open').forEach(h => { if (!h.contains(e.target)) { h.classList.remove('open'); h.firstElementChild.setAttribute('aria-expanded', 'false'); } });
  const t = e.target.closest('[data-act],[data-tab],[data-song],[data-preview]');
  if (!t) return;
  if (t.dataset.act === 'help') {
    const h = t.parentElement, open = h.classList.toggle('open');
    t.setAttribute('aria-expanded', String(open));
    return;
  }
  if (t.dataset.tab) {
    if (t.dataset.tab === 'history') Object.assign(S.history, { entries: null, originals: null, error: '' });   // fresh each visit
    S.tab = t.dataset.tab; render(); return;
  }
  if (t.dataset.song && !t.dataset.act) { S.songId = t.dataset.song; render(); if (SMALL.matches) window.scrollTo(0, 0); return; }
  const act = t.dataset.act;
  if (!act) {           // preview row: ignore clicks on its inputs
    if (!e.target.closest('input,select,button:not([data-preview])')) preview(t.dataset.preview);
    return;
  }
  const s = song(S.songId);
  const item = t.dataset.id ? S.review.items.find(x => x.id === t.dataset.id) : null;
  const dropItem = it => { S.review.items = S.review.items.filter(x => x !== it); };
  switch (act) {
    case 'new-song': {
      const id = M.uniqueId('new_song', new Set(S.m.songs.map(x => x.id)));
      S.m.songs.push({ id, title: 'Nouveau morceau', carnet: null, no: null, in_carnets: true, parts: [] });
      S.songId = id; touch(); break;
    }
    case 'take-free': s.no = M.nextFreeNumber(S.m, s.carnet); touch(); break;
    case 'remove-part': s.parts.splice(Number(t.dataset.i), 1); touch(); return renderEditor();
    case 'dup-part': {   // same PDF, another instrument: the instrument is left empty so it must be chosen
      const p = s.parts[Number(t.dataset.i)];
      s.parts.push({ ...p, instrument: '' });
      touch(); return renderEditor();
    }
    case 'add-file': addFileToSong(s, t.dataset.path); return;
    case 'save': return save();
    case 'reload':
      if (S.dirty && !confirm('Recharger la bibliothèque ? Vos modifications non enregistrées seront perdues.')) return;
      S.dirty = false; return load();
    case 'back-list': S.songId = null; break;
    case 'browse': S.browse.open = !S.browse.open; return renderEditor();
    case 'restore-part': {
      const bp = S.origin.get(s)?.parts[Number(t.dataset.b)];
      if (!bp) return;
      if (S.m.songs.some(x => x !== s && x.parts.some(p => p.path === bp.path))) return toast('Ce PDF est déjà utilisé par un autre morceau');
      const p = structuredClone(bp);
      S.origin.set(p, bp);
      s.parts.push(p);
      touch(); return renderEditor();
    }
    case 'delete-song':
      if (!confirm(`Supprimer « ${s.title} » ? Ses PDF restent sur le disque.` + (s.no != null ? ` Le numéro ${s.no} du carnet ${carnetLabel(s.carnet)} sera retiré.` : ''))) return;
      if (s.carnet && s.no != null) carnet(s.carnet)?.retired.push(s.no);
      S.m.songs = S.m.songs.filter(x => x !== s);
      S.m.setlists.forEach(l => (l.songs = l.songs.filter(id => id !== s.id)));
      S.songId = null; touch(); break;
    case 'goto-song': S.songId = t.dataset.id; S.tab = 'songs'; break;
    case 'bi-carnet': S.byInstr.carnet = t.dataset.c; break;
    case 'accept': {
      if (S.busy) return;
      S.busy = true;
      try { await bakeItems([item]); } finally { S.busy = false; }
      const err = acceptItem(item);
      if (err) return toast(err);
      dropItem(item); touch(); break;
    }
    case 'accept-type': {
      if (S.busy) return;
      const items = S.review.items.filter(x => x.type === t.dataset.type);
      S.busy = true;
      let note;
      try { note = await bakeItems(items, true); } finally { S.busy = false; }
      let ok = 0, ko = 0;
      for (const it of items) {
        if (acceptItem(it)) ko++; else { dropItem(it); ok++; }
      }
      toast(`${ok} accepté(s)` + (ko ? `, ${ko} à corriger (instrument ou numéro)` : '') + (note ? ` · ${note}` : ''), note ? 10000 : 3500);
      touch(); break;
    }
    case 'dismiss': dropItem(item); touch(); break;
    case 'ignore':
      S.review.ignored = [...new Set([...(S.review.ignored || []), ...item.parts.map(p => p.path)])];
      dropItem(item); touch(); break;
    case 'merge':
      Object.assign(item, { type: 'add_parts', song_id: t.dataset.song }); touch(); break;
    case 'unignore': S.review.ignored = []; touch(); toast('Les fichiers ignorés réapparaîtront à la prochaine analyse'); break;
    case 'move': {
      const list = S.m[t.dataset.list], i = Number(t.dataset.i), j = i + Number(t.dataset.d);
      if (j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]]; touch(); break;
    }
    case 'del': S.m[t.dataset.list].splice(Number(t.dataset.i), 1); touch(); break;
    case 'add-carnet': {
      const name = $('#new-carnet').value.trim();
      if (!name) return;
      const id = M.uniqueId(M.slug(name), new Set(S.m.carnets.map(c => c.id)));
      S.m.carnets.push({ id, name, folder: '', retired: [] }); touch(); break;
    }
    case 'add-instr': {
      const name = $('#new-instr').value.trim();
      if (name && !S.m.instruments.includes(name)) { S.m.instruments.push(name); touch(); }
      break;
    }
    case 'add-ver': {
      const name = $('#new-ver').value.trim();
      if (!name) return;
      S.m.versions.push({ id: M.uniqueId(M.slug(name), new Set(S.m.versions.map(x => x.id))), name }); touch(); break;
    }
    case 'add-sl': {
      const name = $('#new-sl').value.trim();
      if (!name) return;
      const id = M.uniqueId(M.slug(name), new Set(S.m.setlists.map(x => x.id)));
      S.m.setlists.push({ id, name, songs: [] }); S.setlistId = id; touch(); break;
    }
    case 'orig-sel': {
      const days = Number(t.dataset.days), now = Date.now() / 1000;
      S.history.sel = new Set(days < 0 ? [] : (S.history.originals || []).filter(f => now - f.mtime >= days * 86400).map(f => f.path));
      if (days > 0 && !S.history.sel.size) toast('Aucun original aussi ancien');
      return render();
    }
    case 'orig-del': {
      const paths = [...S.history.sel];
      if (!paths.length || S.busy) return;
      if (!confirm(`Supprimer définitivement ${paths.length} PDF original(aux) ? Les PDF de la bibliothèque ne changent pas.`)) return;
      S.busy = true;
      try {
        const n = await storage.deleteOriginals(paths);
        toast(`${n} original(aux) supprimé(s)`);
      } catch (e) { toast('Échec de la suppression : ' + e.message, 8000); }
      finally { S.busy = false; }
      Object.assign(S.history, { originals: null, sel: new Set() });
      const gone = new Set(paths.map(p => ORIGINALS_DIR + p));
      S.compare = S.compare.filter(p => !gone.has(p));
      if (gone.has(S.previewPath)) {
        S.previewPath = null;
        $('#preview-frame').src = 'about:blank';
        $('#preview-name').textContent = 'Original supprimé';
        $('#preview-open').hidden = true;
      }
      updateCompare();
      return render();
    }
    case 'del-sl': S.m.setlists = S.m.setlists.filter(x => x.id !== S.setlistId); S.setlistId = null; touch(); break;
    case 'sl-add': return setlistAdd(t.dataset.sid);
    case 'sl-del': S.m.setlists.find(x => x.id === S.setlistId).songs.splice(Number(t.dataset.i), 1); touch(); break;
    case 'sl-move': {
      const l = S.m.setlists.find(x => x.id === S.setlistId).songs, i = Number(t.dataset.i), j = i + Number(t.dataset.d);
      if (j >= 0 && j < l.length) { [l[i], l[j]] = [l[j], l[i]]; touch(); }
      break;
    }
    case 'zip': return exportZip(false);
    case 'manifest-only': return exportZip(true);
    case 'zip-song': return exportZip(false, S.songId);
  }
  render();
});

document.addEventListener('change', async e => {
  if (e.target.dataset.orig != null) {
    const sel = S.history.sel, p = e.target.dataset.orig;
    e.target.checked ? sel.add(p) : sel.delete(p);
    return render();
  }
  const t = e.target;
  const d = t.dataset;
  if (t.id === 'bi-instr') { S.byInstr.instrument = t.value; return render(); }
  if (t.id === 'f-carnet') { S.filter.carnet = t.value; return render(); }
  if (t.id === 'f-dropped') { S.filter.dropped = t.checked; return render(); }
  if (t.id === 'lib-version') { S.m.version = Number(t.value) || 0; return touch(); }
  if (t.id === 'sl-pick') { S.setlistId = t.value || null; return render(); }
  if (t.id === 'sl-name') { S.m.setlists.find(x => x.id === S.setlistId).name = t.value; touch(); return render(); }
  if (t.id === 'ex-dropped') { ex.notInCarnets = t.checked; return render(); }
  if (d.exAll) {   // tick/untick the header's values, keep the others (e.g. "Morceaux sans carnet") as they are
    const g = d.exAll, head = exHeaderValues(g);
    exSet(g, [...exSelected(g).filter(x => !head.includes(x)), ...(t.checked ? head : [])]);
    return render();
  }
  if (d.ex) {
    exSet(d.ex, [...document.querySelectorAll(`[data-ex="${d.ex}"]:checked`)].map(x => x.value));
    return render();
  }
  if (t.id === 'v1-file') {
    const file = t.files[0];
    if (!file) return;
    if (S.m.songs.length && !confirm('Remplacer le catalogue actuel par ce projet V1 ?')) return;
    try {
      const v1 = JSON.parse(await file.text());
      S.m = M.importV1(v1);
      S.review = { items: [], ignored: [] };
      touch(); S.tab = 'songs';
      toast(`${S.m.songs.length} morceaux importés. Enregistrer pour écrire manifest.json, puis analyser le dossier pour trouver les autres PDF.`, 8000);
    } catch (err) { toast('Ce n’est pas un projet V1 : ' + err.message, 8000); }
    return render();
  }
  if (d.songField) {
    const s = song(S.songId);
    let val = t.type === 'checkbox' ? t.checked : t.value;
    if (d.songField === 'no') val = val === '' ? null : Number(val);
    if (d.songField === 'duration') {
      val = M.parseDuration(val);
      if (Number.isNaN(val)) { toast('Durée non comprise : écrire minutes:secondes, par exemple 3:45'); return renderEditor(); }
    }
    if (d.songField === 'carnet') { val = val || null; if (s.carnet !== val) s.no = null; }
    if (d.songField === 'id') {
      val = M.slug(val, 'song');
      if (val !== s.id && S.m.songs.some(x => x.id === val)) { toast('Cet identifiant est déjà pris'); return render(); }
      S.m.setlists.forEach(l => (l.songs = l.songs.map(id => (id === s.id ? val : id))));
      S.songId = val;
    }
    s[d.songField] = val;
    touch();
    if (d.songField === 'title') { renderSongList(); return renderEditor(); }
    return render();
  }
  if (d.part !== undefined) {
    const p = song(S.songId).parts[Number(d.part)];
    const val = d.field === 'instrument' ? pickedInstrument(t) : t.value.trim();
    if (val === null) return renderEditor();
    p[d.field] = val;
    if (d.field === 'instrument') ensureInstruments([p]);
    touch(); return renderEditor();
  }
  if (d.rv) {
    const it = S.review.items.find(x => x.id === d.rv);
    const target = d.rp !== undefined ? it.parts[Number(d.rp)] : it;
    if (d.field === 'instrument') {
      const val = pickedInstrument(t);
      if (val === null) return renderCard(it);
      target.instrument = val;
    } else target[d.field] = t.type === 'checkbox' ? t.checked : d.field === 'no' ? (t.value === '' ? null : Number(t.value)) : t.value;
    if (d.field === 'carnet' && carnet(t.value)) { it.no = it.no ?? null; }
    touch(); return renderCard(it);
  }
  if (d.carnet !== undefined) {
    const c = S.m.carnets[Number(d.carnet)];
    if (d.field === 'retired') c.retired = t.value.split(/[ ,;]+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n));
    else c[d.field] = t.value.trim();
    touch(); return render();
  }
  if (d.instr !== undefined) {
    const old = S.m.instruments[Number(d.instr)], name = t.value.trim();
    if (!name || S.m.instruments.includes(name)) { toast('Nom vide ou déjà utilisé'); return render(); }
    S.m.instruments[Number(d.instr)] = name;
    S.m.songs.forEach(s => s.parts.forEach(p => { if (p.instrument === old) p.instrument = name; }));
    touch(); return render();
  }
  if (d.ver !== undefined) { S.m.versions[Number(d.ver)].name = t.value.trim(); touch(); return render(); }
});

// The set list's song list remembers whether it is unfolded (the tab is redrawn after each change). Opening it
// puts the cursor in its search box.
document.addEventListener('toggle', e => {
  if (e.target.id !== 'sl-add-box') return;
  S.slOpen = e.target.open;
  if (S.slOpen && document.activeElement?.closest('summary')) $('#sl-q')?.focus();
}, true);

document.addEventListener('input', e => {
  if (e.target.id === 'br-q') {
    S.browse.q = e.target.value;
    clearTimeout(S.browse.timer);
    S.browse.timer = setTimeout(() => {
      const el = $('#br-list');
      if (el) el.innerHTML = browserList(unassignedFiles(), M.songFolder(song(S.songId)));
    }, 150);
    return;
  }
  if (e.target.id === 'sl-q') {
    S.slq = e.target.value;
    const ul = $('#sl-results');
    if (ul) ul.innerHTML = setlistResults(S.m.setlists.find(x => x.id === S.setlistId));
    return;
  }
  if (e.target.id === 'f-q') {
    S.filter.q = e.target.value;
    clearTimeout(renderSongList.timer);
    renderSongList.timer = setTimeout(renderSongList, 120);
  }
});

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
  if (e.target.id === 'sl-q' && e.key === 'Enter') { e.preventDefault(); if (M.norm(S.slq)) setlistAdd(setlistMatches()[0]?.id); }
});
window.addEventListener('beforeunload', e => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
$('#btn-save').onclick = save;
$('#btn-scan').onclick = runScan;
$('#btn-logout').onclick = logout;
$('#preview-close').onclick = () => document.body.classList.remove('has-preview');

// ---------------------------------------------------------------- resizable panels

const PANEL_KEY = 'partEB.panels';
const panelVar = { list: '--list-w', preview: '--preview-w' };
function setPanel(name, px) {
  document.documentElement.style.setProperty(panelVar[name], px == null ? '' : px + 'px');
  if (px == null) document.documentElement.style.removeProperty(panelVar[name]);
}
function savePanels() {
  const st = document.documentElement.style;
  try { localStorage.setItem(PANEL_KEY, JSON.stringify({ list: st.getPropertyValue('--list-w'), preview: st.getPropertyValue('--preview-w') })); } catch { /* storage unavailable */ }
}
try {
  const saved = JSON.parse(localStorage.getItem(PANEL_KEY) || '{}');
  for (const k of Object.keys(panelVar)) if (saved[k]) setPanel(k, parseInt(saved[k], 10));
} catch { /* storage unavailable */ }

document.addEventListener('pointerdown', e => {
  const sp = e.target.closest('.splitter');
  if (!sp || e.button !== 0) return;
  e.preventDefault();
  const name = sp.dataset.split;
  try { sp.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
  document.body.classList.add('resizing');
  const move = ev => {
    if (name === 'list') {
      const box = sp.parentElement.getBoundingClientRect();
      setPanel('list', Math.round(Math.max(160, Math.min(ev.clientX - box.left, box.width - 300))));
    } else {
      const box = $('main').getBoundingClientRect();
      setPanel('preview', Math.round(Math.max(200, Math.min(box.right - ev.clientX, box.width - 400))));
    }
  };
  const up = () => {
    sp.removeEventListener('pointermove', move);
    sp.removeEventListener('pointerup', up);
    sp.removeEventListener('pointercancel', up);
    document.body.classList.remove('resizing');
    savePanels();
  };
  sp.addEventListener('pointermove', move);
  sp.addEventListener('pointerup', up);
  sp.addEventListener('pointercancel', up);
});
document.addEventListener('dblclick', e => {
  const sp = e.target.closest('.splitter');
  if (sp) { setPanel(sp.dataset.split, null); savePanels(); }
});

load();
