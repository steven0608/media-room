// Phone Link: photos and videos from your phone, on the big screen.
//
// The shared ZenBa Phone Link service (on the Wakehug server) does the pairing and holds what the phone
// sends only until this headset has it. Still Water uses an anonymous "link-only" session: a random key
// made once and kept in this browser, no account. The headset shows a 6-letter code; on the phone you open
// the address shown and type it. Everything received is kept here, in this browser (IndexedDB), so it
// stays after the service deletes its copy. The key and session token are kept and reused (the service
// limits new sessions and codes per network). Newest kept: MAX_PHOTOS photos and MAX_VIDEOS videos.
import { CONFIG } from './config.js';
import { log } from './log.js';
import { locale } from './i18n.js';

const MAX_PHOTOS = 80;
const MAX_VIDEOS = 12;
const DB_NAME = 'still-water-phone';

const server = () => CONFIG.phoneLink.server.replace(/\/+$/, '');
// The phone page has a short address to type (zenba-link.web.app forwards to the long one);
// any other page the server sends is shown as it is. API calls still go to the server.
export const shortPage = (page) => (!page || /wakehug-proxy/.test(page) ? 'https://zenba-link.web.app' : page);

function randomKey() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); // 43 chars
}

// ---------- local store (IndexedDB) ----------
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('items', mode);
    const out = fn(t.objectStore('items'));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const allLocal = () => tx('readonly', (s) => s.getAll());
const putLocal = (item) => tx('readwrite', (s) => s.put(item));
const deleteLocal = (id) => tx('readwrite', (s) => s.delete(id));

/** A still frame for a video tile (JPEG blob), or null. */
function posterOf(blob) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(blob);
    const done = (out) => { URL.revokeObjectURL(url); v.removeAttribute('src'); resolve(out); };
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.onloadeddata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 3); };
    v.onseeked = () => {
      const c = document.createElement('canvas');
      const s = Math.min(1, 512 / Math.max(v.videoWidth, v.videoHeight));
      c.width = Math.round(v.videoWidth * s) || 320; c.height = Math.round(v.videoHeight * s) || 180;
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob((b) => done({ blob: b, w: v.videoWidth, h: v.videoHeight, duration: v.duration || 0 }), 'image/jpeg', 0.8);
    };
    v.onerror = () => done(null);
    setTimeout(() => done(null), 15000);
    v.src = url;
  });
}

// ---------- the service ----------
class PhoneLink {
  constructor() {
    this.state = { phones: null, code: null, page: '', codeExpires: 0, error: '', syncing: false };
    this.urls = new Map(); // id → { url, cover } object URLs for the session
    this.onChange = () => {};
  }

  get key() {
    let k = localStorage.getItem('sw.phone.key');
    if (!k || k.length !== 43) { k = randomKey(); localStorage.setItem('sw.phone.key', k); }
    return k;
  }

  async _session(force = false) {
    const saved = JSON.parse(localStorage.getItem('sw.phone.session') || 'null');
    if (!force && saved?.token && saved.expiresAt > Date.now() + 60_000) return saved.token;
    const r = await fetch(`${server()}/link/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: CONFIG.phoneLink.app, key: this.key }) });
    if (!r.ok) throw Object.assign(new Error(`session ${r.status}`), { status: r.status, code: (await r.json().catch(() => ({}))).error });
    const s = await r.json();
    localStorage.setItem('sw.phone.session', JSON.stringify(s));
    return s.token;
  }

  async _req(path, { method = 'GET', body, as = 'json' } = {}, retry = true) {
    const token = await this._session();
    const r = await fetch(`${server()}${path}`, {
      method,
      headers: { 'x-wakehug-session': token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, // the service's session header
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && retry) { localStorage.removeItem('sw.phone.session'); return this._req(path, { method, body, as }, false); }
    if (!r.ok) throw Object.assign(new Error(`${path} ${r.status}`), { status: r.status });
    return as === 'blob' ? r.blob() : as === 'none' ? null : r.json();
  }

  /** A fresh 6-letter code for pairing a phone (10 minutes). */
  async newCode() {
    try {
      const c = await this._req('/v1/phone/code', { method: 'POST' });
      Object.assign(this.state, { code: c.code, page: shortPage(c.page), codeExpires: c.expiresAt, error: '' });
    } catch (e) {
      this.state.error = errorKey(e);
      log('phone-code-failed', { status: e.status || 0, code: e.code || '' });
    }
    this.onChange();
  }

  /** Fetch what the phone sent, keep it here, then tell the service it can delete its copy. Returns how many arrived. */
  async sync() {
    if (this.state.syncing) return 0;
    this.state.syncing = true;
    let added = 0;
    try {
      const w = await this._req('/v1/phone');
      this.state.phones = w.phones;
      this.state.error = '';
      if (w.phones && this.state.code) this.state.code = null; // paired: the code card can go
      const done = [];
      for (const it of w.items || []) {
        try {
          if (it.kind === 'photo' && it.image) {
            const blob = await this._req(`/v1/phone/picture/${it.id}`, { as: 'blob' });
            const dim = await imageSize(blob);
            await putLocal({ id: it.id, kind: 'photo', at: it.at, text: it.text || '', blob, ...dim });
            added++;
          } else if (it.kind === 'video' && it.parts) {
            const parts = [];
            for (let n = 0; n < it.parts; n++) parts.push(await this._req(`/v1/phone/video/${it.id}/${n}`, { as: 'blob' }));
            const blob = new Blob(parts, { type: it.mime || 'video/mp4' });
            const poster = await posterOf(blob);
            await putLocal({ id: it.id, kind: 'video', at: it.at, text: it.text || '', blob, thumb: poster?.blob || null, w: poster?.w || 0, h: poster?.h || 0, duration: poster?.duration || 0 });
            added++;
          }
          done.push(it.id); // links and notes aren't for Still Water: let them go too
        } catch (e) { log('phone-item-failed', { kind: it.kind, status: e.status || 0 }); }
      }
      if (done.length) await this._req('/v1/phone/collected', { method: 'POST', body: { ids: done } }).catch(() => {});
      if (added) await this._prune();
    } catch (e) {
      this.state.error = errorKey(e);
      if (e.status !== 400) log('phone-sync-failed', { status: e.status || 0 });
    } finally {
      this.state.syncing = false;
    }
    if (added) log('phone-received', { n: added });
    this.onChange();
    return added;
  }

  async _prune() {
    const all = (await allLocal()).sort((a, b) => b.at - a.at);
    const drop = [...all.filter((x) => x.kind === 'photo').slice(MAX_PHOTOS), ...all.filter((x) => x.kind === 'video').slice(MAX_VIDEOS)];
    for (const x of drop) { await deleteLocal(x.id); this._revoke(x.id); }
  }

  _revoke(id) {
    const u = this.urls.get(id);
    if (u) { URL.revokeObjectURL(u.url); if (u.cover && u.cover !== u.url) URL.revokeObjectURL(u.cover); this.urls.delete(id); }
  }

  /** Everything received, newest first, ready for the library: { id, kind, title, url, cover, at, duration }. */
  async items() {
    let all;
    try { all = await allLocal(); } catch { return []; }
    all.sort((a, b) => b.at - a.at);
    return all.map((x) => {
      let u = this.urls.get(x.id);
      if (!u) {
        const url = URL.createObjectURL(x.blob);
        u = { url, cover: x.kind === 'photo' ? url : x.thumb ? URL.createObjectURL(x.thumb) : null };
        this.urls.set(x.id, u);
      }
      return { id: `phone-${x.id}`, phoneId: x.id, kind: x.kind === 'video' ? 'phone-video' : 'phone-photo', title: x.text || dateLabel(x.at), at: x.at, url: u.url, cover: u.cover, w: x.w, h: x.h, duration: x.duration || 0, localUrl: x.kind === 'video' ? u.url : undefined };
    });
  }

  async remove(phoneId) { await deleteLocal(phoneId); this._revoke(phoneId); this.onChange(); }

  /** Unpair every phone from this headset (what's already here stays). */
  async forget() {
    await this._req('/v1/phone/forget', { method: 'POST', as: 'none' }).catch(() => {});
    this.state.phones = 0;
    this.onChange();
  }
}

function imageSize(blob) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => { resolve({ w: img.naturalWidth, h: img.naturalHeight }); URL.revokeObjectURL(url); };
    img.onerror = () => { resolve({ w: 0, h: 0 }); URL.revokeObjectURL(url); };
    img.src = url;
  });
}

function dateLabel(at) {
  try { return new Date(at).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}

/** An i18n key for what went wrong. */
function errorKey(e) {
  if (e.status === 400 && e.code === 'app') return 'phone.notReady'; // the service doesn't know Still Water yet
  if (e.status === 429) return 'phone.busy';
  if (!e.status) return 'phone.offline';
  return 'phone.failed';
}

export const phone = new PhoneLink();
