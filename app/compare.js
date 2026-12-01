// "Which version is right?" page: shows a few PDFs labelled A, B, C… one at a time or side by side,
// so musicians can say which one to use. Everything comes from the link:
//   compare.html?A=Jaune/x.pdf&B=Jaune/y.pdf&q=Euphonium%20pour%20Jaune%2012   (q: optional question)
import { PhpStorage } from '../js/storage.js';
import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const FONTS = new URL('./vendor/pdfjs/standard_fonts/', import.meta.url).href;
const storage = new PhpStorage('../api.php');
const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const params = new URLSearchParams(location.search);
const files = [...params].filter(([k, v]) => /^[A-Z]$/.test(k) && v).sort(([a], [b]) => a.localeCompare(b));
const question = params.get('q') || 'Quelle est la bonne version ?';

async function start() {
  if (!files.length) return message('Ce lien ne donne aucun fichier à comparer.');
  const res = await fetch('../api.php?a=info', { cache: 'no-store' }).catch(() => null);
  if (!res) return message('Impossible de joindre la bibliothèque.');
  if (res.status === 401) return showLogin();
  show();
}

function message(msg) {
  $('#app').innerHTML = `<div class="center"><div class="box"><h1>partEB</h1><p>${esc(msg)}</p></div></div>`;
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

function show() {
  const several = files.length > 1;
  $('#app').innerHTML = `
    <div class="bar dark cmp-bar"><h1>${esc(question)}</h1><span class="spacer"></span>
      ${several ? files.map(([k]) => `<button data-k="${k}" title="Voir seulement ${k} (touche ${k})">${k}</button>`).join('')
        + `<button data-k="side" title="Toutes les versions côte à côte">Côte à côte</button>` : ''}</div>
    <div class="cmp" style="--n:${files.length}">
      ${files.map(([k]) => `<div class="col" data-col="${k}"><h2>${k}</h2><p class="muted">Chargement…</p></div>`).join('')}</div>`;
  $('.cmp-bar').onclick = e => { const b = e.target.closest('[data-k]'); if (b) setMode(b.dataset.k); };
  document.onkeydown = e => {
    const k = e.key.toUpperCase();
    if (files.some(([f]) => f === k)) setMode(k);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const i = files.findIndex(([f]) => f === current), n = files.length;
      setMode(files[((i < 0 ? 0 : i) + (e.key === 'ArrowRight' ? 1 : n - 1)) % n][0]);
    }
  };
  setMode(several && innerWidth >= 800 ? 'side' : files[0][0]);
  for (const [k, path] of files) render(k, path);
}

let current = null;
function setMode(k) {
  current = k;
  $('.cmp').classList.toggle('side', k === 'side');
  document.querySelectorAll('.col').forEach(c => c.classList.toggle('on', c.dataset.col === k));
  document.querySelectorAll('.cmp-bar [data-k]').forEach(b => b.classList.toggle('on', b.dataset.k === k));
}

/** Every page as an image, sharp enough for this screen whatever the layout (CSS scales it down). */
async function render(k, path) {
  const col = $(`[data-col="${k}"]`);
  try {
    const doc = await pdfjs.getDocument({ url: storage.pdfUrl(path), standardFontDataUrl: FONTS }).promise;
    col.querySelector('p').remove();
    const target = Math.min(1600, Math.max(800, screen.width * devicePixelRatio));
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: target / page.getViewport({ scale: 1 }).width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      col.append(canvas);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    }
  } catch (e) {
    const p = col.querySelector('p') || col.appendChild(document.createElement('p'));
    p.className = 'error';
    p.textContent = e.status === 404 || /404|Missing/i.test(e.message) ? 'Fichier introuvable.' : 'Impossible d’afficher ce fichier.';
  }
}

start();
