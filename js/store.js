/* Standby AV: small helpers, and the browser's own storage (IndexedDB).
   Shows and their media files live in this browser, so a show opens instantly
   and keeps working with no internet. GitHub sync (github.js) copies them between
   computers. */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const copy = v => JSON.parse(JSON.stringify(v));
const now = () => performance.now();
const SILENCE_DB = -60;
const dbToGain = db => (db <= SILENCE_DB ? 0 : Math.pow(10, db / 20));

/** 83.4 -> "1:23.4" */
function clock(s, tenths = true) {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60), r = s - m * 60;
  return tenths ? `${m}:${(Math.floor(r * 10) / 10).toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(r)).padStart(2, '0')}`;
}
/** Short form for list columns: "2.5s", "1:04". */
function short(s) {
  if (s == null || !isFinite(s)) return '';
  if (s < 60) return (s % 1 ? s.toFixed(1) : String(s)) + 's';
  return clock(s, false);
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); if (!t) return;
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), ms);
}

const Store = (() => {
  let dbp;
  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('standby-av', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('shows', { keyPath: 'id' });
        d.createObjectStore('media', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      const r = fn(s);
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
  const urls = new Map();   // media id -> object URL

  return {
    putShow: show => tx('shows', 'readwrite', s => s.put(show)),
    getShow: id => tx('shows', 'readonly', s => s.get(id)),
    deleteShow: id => tx('shows', 'readwrite', s => s.delete(id)),
    async listShows() {
      const all = (await tx('shows', 'readonly', s => s.getAll())) || [];
      return all.map(s => ({ id: s.id, name: s.name, modified: s.modified || 0, cues: s.lists ? s.lists.reduce((n, l) => n + l.cues.length, 0) : (s.cues || []).length }))
        .sort((a, b) => b.modified - a.modified);
    },
    /** Saves a file; its id is a hash of its contents, so the same file is only stored once. */
    async addMedia(file) {
      const buf = await file.arrayBuffer();
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
      const ext = (file.name.match(/\.[a-z0-9]{1,5}$/i) || [''])[0].toLowerCase();
      const id = hash + ext;
      const blob = new Blob([buf], { type: file.type || Media.typeFor(ext) });
      await tx('media', 'readwrite', s => s.put({ id, name: file.name, type: blob.type, size: blob.size, blob, added: Date.now() }));
      return { id, name: file.name, size: blob.size };
    },
    async putMediaBlob(id, name, blob) {
      await tx('media', 'readwrite', s => s.put({ id, name, type: blob.type, size: blob.size, blob, added: Date.now() }));
    },
    hasMedia: async id => !!(await tx('media', 'readonly', s => s.getKey(id))),
    getMedia: id => tx('media', 'readonly', s => s.get(id)),
    /** An object URL for a stored file (cached), or null if this browser doesn't have it. */
    async url(id) {
      if (!id) return null;
      if (urls.has(id)) return urls.get(id);
      const m = await tx('media', 'readonly', s => s.get(id));
      if (!m) return null;
      const u = URL.createObjectURL(m.blob);
      urls.set(id, u);
      return u;
    },
    cachedUrl: id => urls.get(id) || null,
    async persist() { try { return await navigator.storage?.persist?.(); } catch (e) { return false; } },
    async usage() { try { return await navigator.storage.estimate(); } catch (e) { return null; } }
  };
})();

/** What kind of file a media id or name is. */
const Media = {
  audio: /\.(wav|aif|aiff|mp3|m4a|aac|flac|ogg|oga|opus|caf)$/i,
  video: /\.(mp4|m4v|mov|webm|ogv)$/i,
  image: /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i,
  kind(name) { return this.audio.test(name) ? 'audio' : this.video.test(name) ? 'video' : this.image.test(name) ? 'image' : null; },
  typeFor(ext) {
    return ({ '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
      '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
      '.webm': 'video/webm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
      '.svg': 'image/svg+xml' })[ext] || 'application/octet-stream';
  },
  /** Length in seconds of an audio or video file, from its metadata. */
  duration(url, kind) {
    return new Promise(res => {
      const el = document.createElement(kind === 'video' ? 'video' : 'audio');
      el.preload = 'metadata'; el.muted = true;
      const done = v => { el.removeAttribute('src'); el.load(); res(v); };
      el.onloadedmetadata = () => done(isFinite(el.duration) ? el.duration : null);
      el.onerror = () => done(null);
      setTimeout(() => done(null), 8000);
      el.src = url;
    });
  },
  /** Whether a movie has a soundtrack Chrome can play. */
  hasSound(url) {
    return new Promise(res => {
      const v = document.createElement('video');
      v.muted = true; v.preload = 'auto';
      const fin = r => { v.removeAttribute('src'); v.load(); res(r); };
      v.onloadeddata = () => {
        if ('webkitAudioDecodedByteCount' in v || 'audioTracks' in v) {
          if (v.audioTracks) return fin(v.audioTracks.length > 0);
          // Chrome: play a moment muted and see whether any audio was decoded.
          v.play().then(() => setTimeout(() => fin(v.webkitAudioDecodedByteCount > 0), 400)).catch(() => fin(true));
        } else fin(true);
      };
      v.onerror = () => fin(false);
      setTimeout(() => fin(true), 6000);
      v.src = url;
    });
  }
};
