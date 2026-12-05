// Storage layer: everything the tool needs from "where the library lives".
// One implementation per place. This one talks to api.php (local `php -S` or Apache).
// A browser-folder (File System Access) or Google Drive version would expose the same methods.

export class PhpStorage {
  constructor(base = 'api.php') {
    this.base = base;
    this.etags = {};            // file -> ETag last read/written, for conflict detection
  }

  async _fetch(params, opts = {}) {
    const url = this.base + '?' + new URLSearchParams(params);
    const res = await fetch(url, { cache: 'no-store', ...opts });
    if (!res.ok) {
      let msg = res.status + ' ' + res.statusText;
      try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async info() { return (await this._fetch({ a: 'info' })).json(); }

  /** Returns the role given by this password ("read" or "edit"); throws (status 401) when wrong. */
  async login(password) {
    const res = await this._fetch({ a: 'login' }, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    return (await res.json()).role;
  }

  async logout() { await this._fetch({ a: 'logout' }, { method: 'POST' }); }

  /** All PDFs under the library: [{path, size, mtime}] */
  async listPdfs() { return (await this._fetch({ a: 'list' })).json().then(r => r.files); }

  /** Parsed JSON, or null when the file does not exist yet. */
  async readJson(file) {
    try {
      const res = await this._fetch({ a: 'read', f: file });
      this.etags[file] = (res.headers.get('ETag') || '').replace(/"/g, '');
      return await res.json();
    } catch (e) {
      if (e.status === 404) { this.etags[file] = 'new'; return null; }
      throw e;
    }
  }

  async writeJson(file, data) {
    const res = await this._fetch({ a: 'write', f: file }, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-If-Match': this.etags[file] || 'new' },
      body: JSON.stringify(data, null, 1),
    });
    this.etags[file] = (await res.json()).etag;
  }

  /** Files read or written by this page that someone else has saved since: [file]. */
  async changedFiles() {
    const now = await (await this._fetch({ a: 'stamp' })).json();
    return Object.keys(this.etags).filter(f => f in now && now[f] !== this.etags[f]);
  }

  pdfUrl(path) { return this.base + '?' + new URLSearchParams({ a: 'pdf', p: path }); }

  async readPdf(path, opts = {}) {
    const res = await fetch(this.pdfUrl(path), opts);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} : ${path}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Replace a library PDF by `bytes`; `file` is its {size, mtime} as listed, refused if it changed since.
   *  Returns {size, mtime, sha256, original} (original: where the old file was kept). */
  async putPdf(path, bytes, file) {
    const res = await this._fetch({ a: 'putpdf', p: path }, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-If-Match': `${file.size}:${file.mtime}` },
      body: bytes,
    });
    return res.json();
  }

  /** Parsed JSON without remembering its ETag (backups, or the manifest as on disk now): never used to save. */
  async peekJson(file) {
    try { return await (await this._fetch({ a: 'read', f: file })).json(); }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  /** Names of the saved copies of manifest.json in .authoring/backups/, oldest first. */
  async backups() { return (await (await this._fetch({ a: 'backups' })).json()).backups; }

  /** PDFs kept under .authoring/originals/ before their annotations were baked: [{path, size, mtime}], newest first. */
  async originals() { return (await (await this._fetch({ a: 'originals' })).json()).files; }

  async deleteOriginals(paths) {
    const res = await this._fetch({ a: 'delorig' }, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths }),
    });
    return (await res.json()).deleted;
  }

  /** sha256 of library files, in batches so a progress callback can run. */
  async hashes(paths, onProgress) {
    const out = {};
    const BATCH = 40;
    for (let i = 0; i < paths.length; i += BATCH) {
      const chunk = paths.slice(i, i + BATCH);
      const res = await this._fetch({ a: 'hash' }, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: chunk }),
      });
      Object.assign(out, (await res.json()).hashes);
      onProgress && onProgress(Math.min(i + BATCH, paths.length), paths.length);
    }
    return out;
  }
}
