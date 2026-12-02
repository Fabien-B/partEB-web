// partEB player: browse the library, open your part, read it. Plain ES modules, no build step.
// Reads the same server as the authoring tool (../api.php), with the read or the edit password.
import * as M from '../js/model.js';
import { PhpStorage } from '../js/storage.js';
import { resolvePart, voicesOf, partKey, voiceOrder, pickVersion } from './resolve.js';
import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const FONTS = new URL('./vendor/pdfjs/standard_fonts/', import.meta.url).href;
const PDF_CACHE = 'partEB-pdfs';
const DATA_CACHE = 'partEB-data';

const storage = new PhpStorage('../api.php');
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const abs = url => new URL(url, location.href).href;

const S = {
  m: null, info: null,
  cached: new Set(),        // absolute URLs of PDFs stored for offline use
  group: 'all', q: '',
  online: navigator.onLine,
  listScroll: 0,
  fromLibrary: false,       // the viewer was opened from the list: "back" can use history.back()
  panel: { open: false, q: '', group: null, dropped: false, scroll: 0 },   // song list beside the score (closed at start)
};
const NARROW = matchMedia('(max-width: 700px)');   // song list over the score instead of beside it

// ---------------------------------------------------------------- what this device remembers

const store = {
  get(k, d) { try { const v = localStorage.getItem('partEB.player.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('partEB.player.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('partEB.player.' + k); } catch { /* private mode */ } },
  keys() { try { return Object.keys(localStorage).filter(k => k.startsWith('partEB.player.')); } catch { return []; } },
};
let prefs = { name: '', instrument: '', voice: '', version: '', ...store.get('prefs', {}) };
delete prefs.contrast;   // removed feature: forget the old setting
const savePrefs = () => store.set('prefs', prefs);

/** Per-song memory (part played, rotation, zoom). Forgotten when the PDF of that part changed in an update. */
function memoryOf(song) {
  const mem = store.get('song.' + song.id, null);
  if (!mem) return {};
  const p = mem.part && song.parts.find(x => partKey(x) === mem.part);
  if (p && mem.sha && p.sha256 && p.sha256 !== mem.sha) { store.del('song.' + song.id); return {}; }
  return mem;
}
const saveMemory = (song, mem) => store.set('song.' + song.id, mem);

// ---------------------------------------------------------------- helpers

const pdfUrl = p => storage.pdfUrl(p.path) + (p.sha256 ? '&v=' + p.sha256.slice(0, 16) : '');
const isAvailable = p => S.online || S.cached.has(abs(pdfUrl(p)));
const versionName = id => S.m.versions.find(v => v.id === id)?.name || id;
const voiceLabel = v => (v ? `voix ${v}` : 'partie unique');
const carnetName = id => S.m.carnets.find(c => c.id === id)?.name || '';
const songLabel = s => (s.no != null ? `${carnetName(s.carnet)} ${s.no} · ` : '') + s.title;

function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

/** Store the library on the device, so the app opens without the server. (The service worker does it too,
 *  but not on the very first visit, before it controls the page.) Same URLs as the requests it replaces. */
function keepForOffline(manifest) {
  if (!('caches' in window)) return;
  const json = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  caches.open(DATA_CACHE).then(c => Promise.all([
    c.put(abs('../api.php?a=info'), json(S.info)),
    c.put(abs('../api.php?' + new URLSearchParams({ a: 'read', f: 'manifest.json' })), json(manifest)),
  ])).catch(() => {});
}

async function refreshCached(cleanup = false) {
  if (!('caches' in window)) return;
  const cache = await caches.open(PDF_CACHE);
  const keys = await cache.keys();
  if (cleanup) {    // drop PDFs the library no longer uses (old versions after an update)
    const wanted = new Set(S.m.songs.flatMap(s => s.parts.map(p => abs(pdfUrl(p)))));
    await Promise.all(keys.filter(r => !wanted.has(r.url)).map(r => cache.delete(r)));
  }
  S.cached = new Set((await cache.keys()).map(r => r.url));
}

// ---------------------------------------------------------------- start, login

async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  // Not storage.info(): the service worker's "offline" mark (server unreachable, answer from the device) is needed.
  try {
    const res = await fetch('../api.php?a=info', { cache: 'no-store' });
    if (res.status === 401) return showLogin();
    if (!res.ok) throw new Error(res.status + ' ' + res.statusText);
    S.online = navigator.onLine && res.headers.get('X-partEB-Offline') !== '1';
    S.info = await res.json();
  } catch (e) {
    return fatal(navigator.onLine ? 'Impossible de joindre la bibliothèque : ' + e.message : 'Pas de connexion, et rien n’est encore enregistré sur cet appareil.');
  }
  let m;
  try { m = await storage.readJson('manifest.json'); } catch (e) {
    if (e.status === 401) return showLogin();
    return fatal('Impossible de lire la bibliothèque : ' + e.message);
  }
  if (!m) return fatal('La bibliothèque est encore vide.');
  S.m = M.normalizeManifest(m);
  if (S.online) keepForOffline(m);
  await refreshCached(true).catch(() => {});
  if (!S.m.instruments.includes(prefs.instrument)) { location.replace('#/reglages'); }
  route();
}

function fatal(msg) {
  $('#app').innerHTML = `<div class="center"><div class="box"><h1>partEB</h1><p>${esc(msg)}</p>
    <button class="primary" onclick="location.reload()">Réessayer</button></div></div>`;
}

function showLogin(error = '') {
  $('#app').innerHTML = `<div class="center"><form class="box" id="login">
    <h1>partEB</h1>
    <label for="pw">Mot de passe de la banda</label>
    <input type="password" id="pw" autocomplete="current-password" required>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <button class="primary">Entrer</button></form></div>`;
  $('#pw').focus();
  $('#login').onsubmit = async e => {
    e.preventDefault();
    e.target.querySelector('button').disabled = true;
    try { await storage.login($('#pw').value); start(); }
    catch (err) { showLogin(err.status === 401 ? 'Mot de passe incorrect.' : 'Connexion impossible : ' + err.message); }
  };
}

// ---------------------------------------------------------------- routing (#/, #/morceau/<id>, #/reglages)

function route() {
  if (!S.m) return;
  const h = location.hash;
  if (!h.startsWith('#/morceau/')) closeViewer();
  if (h.startsWith('#/morceau/')) return openSong(decodeURIComponent(h.slice('#/morceau/'.length)));
  if (h === '#/reglages') return renderPrefs();
  renderLibrary();
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------- library

function groups() {
  const g = [{ id: 'all', name: 'Tous les morceaux' }];
  for (const c of S.m.carnets) g.push({ id: 'c:' + c.id, name: c.name });
  if (S.m.songs.some(s => !s.carnet)) g.push({ id: 'c:', name: 'Sans carnet' });
  if (S.m.songs.some(s => !s.in_carnets)) g.push({ id: 'dropped', name: 'Retirés des carnets' });
  for (const l of S.m.setlists) g.push({ id: 'l:' + l.id, name: l.name, setlist: true });
  return g;
}

function songsOf(gid) {
  if (gid.startsWith('l:')) {
    const l = S.m.setlists.find(x => 'l:' + x.id === gid);
    return (l?.songs || []).map(id => S.m.songs.find(s => s.id === id)).filter(Boolean);
  }
  const keep = gid === 'all' ? () => true : gid === 'dropped' ? s => !s.in_carnets : s => 'c:' + (s.carnet || '') === gid;
  return M.sortSongs(S.m, S.m.songs.filter(keep));
}

/** The PDFs "make available offline" fetches: every voice of my instrument, in my version. */
function offlineParts(songs) {
  const out = [];
  for (const s of songs) for (const v of voicesOf(s, prefs.instrument)) {
    const p = pickVersion(S.m, s.parts.filter(x => x.instrument === prefs.instrument && (x.voice || '') === v), prefs.version);
    if (p) out.push(p);
  }
  return out;
}

function songRow(s, showCarnet) {
  const voices = voicesOf(s, prefs.instrument);
  const r = resolvePart(S.m, s, prefs, memoryOf(s));
  const ready = r.part && S.cached.has(abs(pdfUrl(r.part)));
  const off = !S.online && !(r.part && ready);
  const mine = !voices.length ? '<span class="muted">pas de partie</span>'
    : voices.length === 1 && !voices[0] ? '' : esc(voices.map(v => v || '—').join(' · '));
  return `<li><a href="#/morceau/${encodeURIComponent(s.id)}" class="song ${off ? 'off' : ''} ${s.in_carnets ? '' : 'dropped'} ${voices.length ? '' : 'none'}">
    <span class="no">${s.no != null ? (showCarnet ? esc(carnetName(s.carnet)) + ' ' : '') + s.no : ''}</span>
    <span class="t">${esc(s.title)}${s.in_carnets ? '' : ' <span class="tag">retiré</span>'}</span>
    <span class="mine" title="Voix disponibles pour ${esc(prefs.instrument)}">${mine}</span>
    <span class="dl" title="${ready ? 'Disponible hors-ligne' : ''}">${ready ? '✓' : ''}</span></a></li>`;
}

function renderLibrary() {
  const gs = groups();
  if (!gs.some(g => g.id === S.group)) S.group = 'all';
  const q = M.norm(S.q);
  const list = q ? M.sortSongs(S.m, S.m.songs.filter(s => M.norm(s.title).includes(q) || String(s.no) === q))
    : songsOf(S.group);
  const g = gs.find(x => x.id === S.group);
  const parts = offlineParts(list);
  const have = parts.filter(p => S.cached.has(abs(pdfUrl(p)))).length;
  $('#app').innerHTML = `<div class="lib">
  <header class="bar">
    <strong class="brand">partEB</strong>
    <input type="search" id="q" placeholder="Chercher un titre ou un numéro" value="${esc(S.q)}" autocomplete="off">
    <span class="spacer"></span>
    ${S.online ? '' : '<span class="tag warn" title="Seules les partitions enregistrées sur cet appareil s’ouvrent">hors-ligne</span>'}
    <a class="btn" href="#/reglages" title="Réglages">${esc(prefs.instrument || 'Réglages')}${prefs.voice && prefs.voice !== 'ask' ? ' · ' + esc(voiceLabel(prefs.voice)) : ''} ⚙</a>
  </header>
  <div class="cols">
    <nav class="groups">${gs.map(x => `<button data-group="${esc(x.id)}" class="${x.id === S.group && !q ? 'sel' : ''} ${x.setlist ? 'setlist' : ''}">${esc(x.name)}</button>`).join('')}</nav>
    <main class="list">
      <div class="listhead"><h2>${q ? `Recherche « ${esc(S.q)} »` : esc(g.name)}</h2>
        <span class="muted">${list.length} morceau(x)</span><span class="spacer"></span>
        ${parts.length ? `<span class="muted mini">${have}/${parts.length} partitions hors-ligne</span>
          ${S.online && have < parts.length ? `<button id="dl-group">Enregistrer pour hors-ligne</button>` : ''}` : ''}</div>
      <ul class="songs">${list.map(s => songRow(s, S.group === 'all' || S.group === 'dropped' || !!q || S.group.startsWith('l:'))).join('')
        || '<li class="muted pad">Aucun morceau.</li>'}</ul>
      <p class="foot muted mini">Bibliothèque v${S.m.version} · ${esc(S.m.date)}</p>
    </main>
  </div></div>`;
  const ul = $('.list');
  ul.scrollTop = S.listScroll;
  ul.addEventListener('scroll', () => { S.listScroll = ul.scrollTop; }, { passive: true });
  $('#q').addEventListener('input', e => {
    S.q = e.target.value;
    clearTimeout(renderLibrary.timer);
    renderLibrary.timer = setTimeout(() => { const pos = e.target.selectionStart; S.listScroll = 0; renderLibrary(); const i = $('#q'); i.focus(); i.setSelectionRange(pos, pos); }, 150);
  });
  document.querySelectorAll('[data-group]').forEach(b => (b.onclick = () => { S.group = b.dataset.group; S.q = ''; S.listScroll = 0; renderLibrary(); }));
  document.querySelectorAll('a.song').forEach(a => (a.onclick = () => { S.fromLibrary = true; }));
  $('#dl-group')?.addEventListener('click', e => downloadParts(parts, e.target));
}

async function downloadParts(parts, btn) {
  if (!('caches' in window)) return toast('Ce navigateur ne peut pas enregistrer de partitions.');
  navigator.storage?.persist?.().catch(() => {});
  const cache = await caches.open(PDF_CACHE);
  const todo = parts.filter(p => !S.cached.has(abs(pdfUrl(p))));
  let done = 0, failed = 0;
  btn.disabled = true;
  for (const p of todo) {
    try { await cache.add(pdfUrl(p)); S.cached.add(abs(pdfUrl(p))); } catch { failed++; }
    btn.textContent = `${++done}/${todo.length}…`;
  }
  toast(failed ? `${todo.length - failed} partitions enregistrées, ${failed} en échec.` : `${todo.length} partitions enregistrées sur cet appareil.`);
  if (location.hash === '' || location.hash === '#/') renderLibrary();
}

// ---------------------------------------------------------------- preferences

function renderPrefs() {
  const voices = [...new Set(S.m.songs.flatMap(s => s.parts.map(p => p.voice || '')).filter(Boolean))].sort(voiceOrder);
  const first = !S.m.instruments.includes(prefs.instrument);
  $('#app').innerHTML = `<div class="page">
  <header class="bar">${first ? '' : '<a class="btn" href="#/">←</a>'}<strong>Réglages</strong></header>
  <form id="prefs" class="prefs">
    ${first ? '<p class="note">Choisir son instrument pour commencer.</p>' : ''}
    <label>Instrument
      <select name="instrument" required><option value="">— choisir —</option>
      ${S.m.instruments.map(i => `<option ${i === prefs.instrument ? 'selected' : ''}>${esc(i)}</option>`).join('')}</select></label>
    <label>Voix
      <select name="voice">
        <option value="" ${!prefs.voice ? 'selected' : ''}>La 1re voix disponible (recommandé)</option>
        ${voices.map(v => `<option value="${esc(v)}" ${v === prefs.voice ? 'selected' : ''}>${esc(voiceLabel(v))}</option>`).join('')}
        <option value="ask" ${prefs.voice === 'ask' ? 'selected' : ''}>Me demander à chaque fois</option></select>
      <small>Chaque morceau a besoin d’au moins un musicien sur la 1re voix.</small></label>
    <label>Version
      <select name="version">${S.m.versions.map(v => `<option value="${esc(v.id)}" ${v.id === (prefs.version || M.defaultVersion(S.m)) ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>
      <small>Si la couleur manque, le noir &amp; blanc est utilisé.</small></label>
    <label>Nom affiché <input name="name" value="${esc(prefs.name)}" autocomplete="nickname">
      <small>Pour les sessions de répétition (plus tard).</small></label>
    <button class="primary">Enregistrer</button>
  </form>
  ${first ? '' : `<section class="prefs">
    <h3>Cet appareil</h3>
    <p class="muted mini" id="usage">Bibliothèque v${S.m.version} · ${esc(S.m.date)} · ${S.m.songs.length} morceaux · ${S.cached.size} partitions hors-ligne</p>
    <div class="row"><button id="clear-pdfs">Effacer les partitions hors-ligne</button>
    <button id="clear-memory">Oublier les parties et rotations mémorisées</button>
    ${S.info?.auth ? '<button id="logout" class="danger">Se déconnecter</button>' : ''}</div>
    ${S.info?.role === 'edit' ? '<p class="mini"><a href="../">Ouvrir l’outil d’édition de la bibliothèque</a></p>' : ''}
  </section>`}</div>`;
  navigator.storage?.estimate?.().then(e => { const u = $('#usage'); if (u && e.usage) u.textContent += ` · ${(e.usage / 1048576).toFixed(0)} Mo utilisés`; }).catch(() => {});
  $('#prefs').onsubmit = e => {
    e.preventDefault();
    const f = new FormData(e.target);
    prefs = { ...prefs, instrument: f.get('instrument'), voice: f.get('voice'), version: f.get('version'), name: f.get('name').trim() };
    savePrefs();
    location.hash = '#/';
  };
  $('#clear-pdfs')?.addEventListener('click', async () => {
    if (!confirm('Effacer toutes les partitions enregistrées sur cet appareil ?')) return;
    await caches.delete(PDF_CACHE); await refreshCached(); renderPrefs(); toast('Partitions effacées.');
  });
  $('#clear-memory')?.addEventListener('click', () => {
    store.keys().filter(k => k.startsWith('partEB.player.song.')).forEach(k => localStorage.removeItem(k));
    toast('Mémoire des morceaux effacée.');
  });
  $('#logout')?.addEventListener('click', async () => {
    if (!confirm('Se déconnecter ? Les partitions enregistrées sur cet appareil seront effacées.')) return;
    try { await storage.logout(); } catch { /* offline: the cookie stays, the caches go */ }
    await Promise.all([caches.delete(PDF_CACHE), caches.delete(DATA_CACHE)]);
    location.replace('./');
  });
}

// ---------------------------------------------------------------- viewer

const V = { song: null, part: null, doc: null, page: 1, pages: 0, mem: null, canvases: new Map(), wake: null, token: 0 };

function closeViewer() {
  if (!V.song) return;
  V.token++;
  V.doc?.destroy();
  Object.assign(V, { song: null, part: null, doc: null, canvases: new Map() });
  V.wake?.release().catch(() => {});
  V.wake = null;
}

function back() {
  if (S.fromLibrary) { S.fromLibrary = false; history.back(); } else location.hash = '#/';
}

async function openSong(id) {
  const song = S.m.songs.find(s => s.id === id);
  if (!song) { location.replace('#/'); return; }
  if (V.song?.id === id) return;
  closeViewer();
  V.song = song;
  renderViewer();
  keepAwake();
  const mem = memoryOf(song);
  const r = resolvePart(S.m, song, prefs, mem);
  if (r.ask) {
    return showPartMenu(r.ask === 'voice' ? `Quelle voix de ${prefs.instrument} ?` : `Pas de partie pour ${prefs.instrument} dans ce morceau : choisir une partie.`, true);
  }
  await showPart(r.part, mem);
  if (r.from === 'prefs' && r.voices.length > 1 && !(prefs.voice && prefs.voice !== 'ask')) {
    toast(`${r.voices.length} voix pour ${prefs.instrument} (${r.voices.map(v => v || '—').join(', ')}). Vous êtes sur la ${voiceLabel(r.part.voice)}.`);
  }
}

function renderViewer() {
  const s = V.song;
  $('#app').innerHTML = `<div class="viewer">
  <header class="bar dark">
    <button id="v-back" title="Retour à la liste (Échap)">←</button>
    <button id="v-list" class="${S.panel.open ? 'on' : ''}" title="Afficher ou masquer la liste des morceaux (L)">☰</button>
    <span class="vtitle" title="${esc(songLabel(s))}">${esc(songLabel(s))}</span>
    <button id="v-part" class="part" title="Changer de partie">…</button>
    <span class="spacer"></span>
    <span class="tools">
      <button id="v-prev" title="Page précédente (←)">‹</button><span id="v-page" class="pageno"></span><button id="v-next" title="Page suivante (→)">›</button>
      <button id="v-rot" title="Tourner (R)">⟳</button>
      <button id="v-out" title="Dézoomer (−)">−</button><button id="v-in" title="Zoomer (+)">+</button>
      <button id="v-fit" title="Page entière ou largeur">↔</button>
      <button id="v-reset" title="Oublier la partie, la rotation et le zoom de ce morceau">↺</button>
    </span>
  </header>
  <div id="vbody" class="vbody ${S.panel.open ? '' : 'closed'}">
    ${songPanelHtml()}
    <div id="stage" class="stage"><p class="msg">Chargement…</p></div>
  </div>
  <div id="menu" class="menu" hidden></div></div>`;
  setupSongPanel();
  $('#v-back').onclick = back;
  $('#v-list').onclick = () => toggleSongPanel();
  $('#v-part').onclick = () => ($('#menu').hidden ? showPartMenu() : ($('#menu').hidden = true));
  $('#v-prev').onclick = () => turn(-1);
  $('#v-next').onclick = () => turn(1);
  $('#v-rot').onclick = () => setView({ rotation: ((V.mem?.rotation || 0) + 90) % 360 });
  $('#v-in').onclick = () => setView({ zoom: clampZoom((V.mem?.zoom || 1) * 1.25) });
  $('#v-out').onclick = () => setView({ zoom: clampZoom((V.mem?.zoom || 1) / 1.25) });
  $('#v-fit').onclick = () => setView({ fit: V.mem?.fit === 'width' ? 'page' : 'width', zoom: 1 });
  $('#v-reset').onclick = () => {
    store.del('song.' + V.song.id);
    const id = V.song.id; closeViewer(); openSong(id);
    toast('Partie, rotation et zoom oubliés pour ce morceau.');
  };
  setupStage($('#stage'));
}

// ---------------------------------------------------------------- song list beside the score (as in the editor)

function panelGroups() { return groups().filter(g => g.id !== 'dropped'); }   // the checkbox shows dropped songs

function panelSongs() {
  const P = S.panel, q = M.norm(P.q), setlist = P.group.startsWith('l:');
  return songsOf(P.group).filter(s => (setlist || P.dropped || s.in_carnets) && (!q || M.norm(s.title).includes(q) || String(s.no) === q));
}

function panelListHtml() {
  const setlist = S.panel.group.startsWith('l:');
  let html = '', group;
  for (const s of panelSongs()) {
    if (!setlist && s.carnet !== group) { group = s.carnet; html += `<h4>${esc(carnetName(group) || 'Sans carnet')}</h4>`; }
    const r = resolvePart(S.m, s, prefs, memoryOf(s));
    const off = !S.online && !(r.part && S.cached.has(abs(pdfUrl(r.part))));
    html += `<li><a href="#/morceau/${encodeURIComponent(s.id)}" data-song="${esc(s.id)}" class="${s.id === V.song?.id ? 'sel' : ''} ${s.in_carnets ? '' : 'dropped'} ${off ? 'off' : ''}">
      <span class="no">${s.no != null ? (setlist ? esc(carnetName(s.carnet)) + ' ' : '') + s.no : ''}</span><span class="t">${esc(s.title)}</span></a></li>`;
  }
  return html || '<li class="muted pad">Aucun morceau ne correspond.</li>';
}

function songPanelHtml() {
  const P = S.panel, gs = panelGroups();
  if (!gs.some(g => g.id === P.group)) P.group = gs.some(g => g.id === S.group) ? S.group : 'all';
  const opt = g => `<option value="${esc(g.id)}" ${g.id === P.group ? 'selected' : ''}>${esc(g.name)}</option>`;
  const lists = gs.filter(g => g.setlist);
  return `<aside id="v-songs" class="vsongs"><div class="filters">
    <input type="search" id="p-q" placeholder="Chercher un titre ou un numéro" value="${esc(P.q)}" autocomplete="off">
    <select id="p-group">${gs.filter(g => !g.setlist).map(opt).join('')}${lists.length ? `<optgroup label="Programmes">${lists.map(opt).join('')}</optgroup>` : ''}</select>
    <label class="mini"><input type="checkbox" id="p-dropped" ${P.dropped ? 'checked' : ''}> afficher les morceaux retirés des carnets</label>
    </div><ul id="p-list">${panelListHtml()}</ul></aside>`;
}

function renderPanelList() {
  const ul = $('#p-list');
  if (ul) { ul.innerHTML = panelListHtml(); ul.scrollTop = 0; }
}

function setupSongPanel() {
  const P = S.panel, ul = $('#p-list');
  ul.addEventListener('scroll', () => { P.scroll = ul.scrollTop; }, { passive: true });
  $('#p-q').addEventListener('input', e => { P.q = e.target.value; clearTimeout(setupSongPanel.timer); setupSongPanel.timer = setTimeout(renderPanelList, 150); });
  $('#p-group').onchange = e => { P.group = e.target.value; renderPanelList(); };
  $('#p-dropped').onchange = e => { P.dropped = e.target.checked; renderPanelList(); };
  // Switching song from the list replaces the history entry: "back" still goes to the library.
  ul.addEventListener('click', e => {
    const a = e.target.closest('a[data-song]');
    if (!a) return;
    e.preventDefault();
    if (NARROW.matches) P.open = false;
    location.replace(a.getAttribute('href'));
  });
  if (P.open) showPanelScroll();
}

/** Restore the list's scroll, or bring the current song into view. */
function showPanelScroll() {
  const ul = $('#p-list');
  if (!ul) return;
  ul.scrollTop = S.panel.scroll;
  const sel = ul.querySelector('a.sel');
  if (sel && (sel.offsetTop < ul.scrollTop || sel.offsetTop + sel.offsetHeight > ul.scrollTop + ul.clientHeight)) sel.scrollIntoView({ block: 'center' });
}

function toggleSongPanel(open = !S.panel.open) {
  S.panel.open = open;
  $('#vbody')?.classList.toggle('closed', !open);
  $('#v-list')?.classList.toggle('on', open);
  if (open) showPanelScroll();
  if (!NARROW.matches && V.doc) draw();   // beside the score: the page has less room
}

/** Part picker: my instrument first, then the others in library order. Parts not available offline are greyed. */
function showPartMenu(message = '', required = false) {
  const s = V.song, menu = $('#menu');
  const instruments = [...new Set(M.sortParts(S.m, s.parts).map(p => p.instrument))];
  instruments.sort((a, b) => (b === prefs.instrument) - (a === prefs.instrument));
  menu.innerHTML = `${message ? `<p class="note">${esc(message)}</p>` : ''}
    ${instruments.map(i => {
      const ps = M.sortParts(S.m, s.parts.filter(p => p.instrument === i));
      const manyVersions = new Set(ps.map(p => p.version)).size > 1;
      return `<div class="grp"><h4>${esc(i)}${i === prefs.instrument ? ' <span class="tag">mon instrument</span>' : ''}</h4>
        ${ps.map(p => `<button data-key="${esc(partKey(p))}" class="${V.part === p ? 'sel' : ''}" ${isAvailable(p) ? '' : 'disabled title="Pas enregistrée sur cet appareil"'}>
          ${esc(voiceLabel(p.voice))}${manyVersions ? ' · ' + esc(versionName(p.version)) : ''}</button>`).join('')}</div>`;
    }).join('') || '<p class="muted">Ce morceau n’a aucune partie.</p>'}
    ${required ? '' : '<div class="row"><button id="menu-close">Fermer</button></div>'}`;
  menu.hidden = false;
  menu.querySelectorAll('[data-key]').forEach(b => (b.onclick = () => {
    menu.hidden = true;
    showPart(s.parts.find(p => partKey(p) === b.dataset.key), V.mem || memoryOf(s));
  }));
  $('#menu-close')?.addEventListener('click', () => (menu.hidden = true));
}

async function showPart(part, mem) {
  const song = V.song;
  V.part = part;
  V.mem = { rotation: 0, zoom: 1, fit: 'page', ...mem, part: partKey(part), sha: part.sha256 || null };
  saveMemory(song, V.mem);
  $('#v-part').textContent = `${part.instrument} · ${voiceLabel(part.voice)}${part.version !== M.defaultVersion(S.m) ? ' · ' + versionName(part.version) : ''} ▾`;
  const token = ++V.token;
  V.doc?.destroy(); V.doc = null; V.canvases = new Map();
  const stage = $('#stage');
  stage.innerHTML = '<p class="msg">Chargement…</p>';
  if (!isAvailable(part)) { stage.innerHTML = '<p class="msg">Cette partie n’est pas enregistrée sur cet appareil, et il n’y a pas de connexion.</p>'; return; }
  try {
    const res = await fetch(pdfUrl(part));
    if (!res.ok) throw new Error(res.status === 404 ? 'fichier introuvable sur le serveur' : res.status + ' ' + res.statusText);
    const data = await res.arrayBuffer();
    if (token !== V.token) return;
    S.cached.add(abs(pdfUrl(part)));
    const doc = await pdfjs.getDocument({ data, standardFontDataUrl: FONTS }).promise;
    if (token !== V.token) { doc.destroy(); return; }
    V.doc = doc; V.pages = doc.numPages; V.page = 1;
    draw();
  } catch (e) {
    if (token === V.token) stage.innerHTML = `<p class="msg">Impossible d’ouvrir la partition : ${esc(e.message)}</p>`;
  }
}

const clampZoom = z => Math.min(5, Math.max(0.4, z));

function setView(change) {
  if (!V.mem || !V.doc) return;
  Object.assign(V.mem, change);
  saveMemory(V.song, V.mem);
  draw();
}

function turn(d) {
  if (!V.doc) return;
  const n = V.page + d;
  if (n < 1 || n > V.pages) { flash(d > 0 ? 'Dernière page' : 'Première page'); return; }
  V.page = n;
  draw(true);
}

function flash(msg) {
  const st = $('#stage');
  st.querySelector('.edge')?.remove();
  st.insertAdjacentHTML('beforeend', `<span class="edge">${esc(msg)}</span>`);
  setTimeout(() => st.querySelector('.edge')?.remove(), 900);
}

/** Size a page so it fits the stage (whole page, or width), times the zoom. */
async function pageCanvas(n) {
  const stage = $('#stage');
  const page = await V.doc.getPage(n);
  const rot = (page.rotate + V.mem.rotation) % 360;
  const base = page.getViewport({ scale: 1, rotation: rot });
  const fitW = (stage.clientWidth - 8) / base.width, fitH = (stage.clientHeight - 8) / base.height;
  let css = (V.mem.fit === 'width' ? fitW : Math.min(fitW, fitH)) * V.mem.zoom;
  const dpr = window.devicePixelRatio || 1;
  // Keep the bitmap under ~16 Mpx: browsers refuse bigger canvases.
  const maxScale = Math.sqrt(16e6 / (base.width * base.height));
  const px = Math.min(css * dpr, maxScale);
  const key = `${n}|${rot}|${css.toFixed(3)}|${px.toFixed(3)}`;
  let c = V.canvases.get(key);
  if (!c) {
    const vp = page.getViewport({ scale: px, rotation: rot });
    c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    await page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp }).promise;
    V.canvases.set(key, c);
    if (V.canvases.size > 8) V.canvases.delete(V.canvases.keys().next().value);   // keep the 8 last pages rendered
  }
  c.style.width = Math.floor(base.width * css) + 'px';
  c.style.height = Math.floor(base.height * css) + 'px';
  return c;
}

async function draw(newPage = false) {
  const token = V.token, n = V.page;
  const stage = $('#stage');
  if (!stage || !V.doc) return;
  let c;
  try { c = await pageCanvas(n); } catch (e) { if (token === V.token) stage.innerHTML = `<p class="msg">Erreur d’affichage : ${esc(e.message)}</p>`; return; }
  if (token !== V.token || n !== V.page) return;
  c.style.transform = '';
  stage.replaceChildren(c);
  if (newPage) stage.scrollTo(0, 0);
  $('#v-page').textContent = `${n}/${V.pages}`;
  // Render the next page in advance so the page turn is instant.
  if (n < V.pages) (window.requestIdleCallback || setTimeout)(() => { if (token === V.token) pageCanvas(n + 1).catch(() => {}); });
}

/** Tap left/right half to turn pages; pinch or Ctrl+wheel to zoom. */
function setupStage(stage) {
  const pts = new Map();
  let pinch = null, lastPinch = 0;
  stage.addEventListener('click', e => {
    if (Date.now() - lastPinch < 400 || !V.doc) return;
    if (!$('#menu').hidden) { $('#menu').hidden = true; return; }
    if (S.panel.open && NARROW.matches) { toggleSongPanel(false); return; }
    const r = stage.getBoundingClientRect();
    turn(e.clientX - r.left < r.width / 2 ? -1 : 1);
  });
  stage.addEventListener('pointerdown', e => {
    pts.set(e.pointerId, e);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), r: 1 }; }
  });
  stage.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, e);
    if (pinch && pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch.r = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / pinch.d;
      const c = stage.querySelector('canvas');
      if (c) c.style.transform = `scale(${pinch.r})`;
    }
  });
  const end = e => {
    pts.delete(e.pointerId);
    if (pinch && pts.size < 2) {
      const r = pinch.r; pinch = null; lastPinch = Date.now();
      if (Math.abs(r - 1) > 0.05) setView({ zoom: clampZoom((V.mem?.zoom || 1) * r) });
      else { const c = stage.querySelector('canvas'); if (c) c.style.transform = ''; }
    }
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    clearTimeout(stage.wheelTimer);
    stage.wheelZoom = (stage.wheelZoom || 1) * Math.exp(-e.deltaY / 300);
    const c = stage.querySelector('canvas');
    if (c) c.style.transform = `scale(${stage.wheelZoom})`;
    stage.wheelTimer = setTimeout(() => { const z = stage.wheelZoom; stage.wheelZoom = 1; setView({ zoom: clampZoom((V.mem?.zoom || 1) * z) }); }, 200);
  }, { passive: false });
}

// Keyboard and page-turn pedals (they send arrow or page keys).
document.addEventListener('keydown', e => {
  if (!V.song || e.target.closest?.('input,select,textarea')) return;
  const k = e.key;
  if (['ArrowRight', 'PageDown', ' '].includes(k)) { e.preventDefault(); turn(1); }
  else if (['ArrowLeft', 'PageUp'].includes(k)) { e.preventDefault(); turn(-1); }
  else if (k === 'Escape') { if (!$('#menu').hidden) $('#menu').hidden = true; else if (S.panel.open) toggleSongPanel(false); else back(); }
  else if (k === 'l' || k === 'L') toggleSongPanel();
  else if (k === 'r' || k === 'R') $('#v-rot').click();
  else if (k === '+' || k === '=') $('#v-in').click();
  else if (k === '-') $('#v-out').click();
});

let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => V.doc && draw(), 150); });

// Screen stays on while a part is shown (released when leaving the viewer or the app).
async function keepAwake() {
  try { if (V.song && !V.wake && document.visibilityState === 'visible') { V.wake = await navigator.wakeLock?.request('screen'); V.wake?.addEventListener('release', () => { V.wake = null; }); } } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

window.addEventListener('online', () => { if (S.m) start(); });   // re-check the server, refresh the library
window.addEventListener('offline', () => { S.online = false; if (!V.song && location.hash !== '#/reglages') renderLibrary(); });

start();
