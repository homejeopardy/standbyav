/* Standby AV: a wireless projector screen (projector.html?room=<ROOM>&p=<projector id>).
   This device joins the relay room, says hello, and the Standby AV computer answers with the
   projector's layout (boxes, corner pins, masks, soft edges) and what it shows. A direct WebRTC
   link is then made for speed and for the media files, which are saved here (IndexedDB) so a
   reload or a reconnect doesn't send them again. projector.js draws everything, exactly as in
   a projector window on the main computer; the corner pins are fractions of this screen.
   When the layout says send: 'stream', no files come: each box arrives as a live WebRTC video
   track (drawn by the computer) and is shown as that box's whole picture, still inside its
   corner pin, masks and soft edges.
   Protocol: docs/protocols.md ("Wireless projectors"). */
'use strict';
(() => {
  const qs = new URLSearchParams(location.search);
  const ROOM = String(qs.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8), PID = qs.get('p') || '';
  if (!ROOM || !PID) return;
  document.body.classList.add('wireless');

  const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
  const PIECE = 1024 * 1024;
  const DEV = sessionStorage.getItem('sav-screen-dev') || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
  sessionStorage.setItem('sav-screen-dev', DEV);
  const $ = s => document.querySelector(s);
  const devNow = () => performance.timeOrigin + performance.now();
  const dec = new TextDecoder();

  /* ---------- saved media (IndexedDB "sav-screen": media, parts) ---------- */
  const DB = (() => {
    let p;
    const db = () => p || (p = new Promise((res, rej) => {
      const slow = setTimeout(() => { p = null; rej(new Error('storage did not open')); }, 5000);
      const r = indexedDB.open('sav-screen', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('media', { keyPath: 'id' }); r.result.createObjectStore('parts', { keyPath: 'k' }); };
      r.onsuccess = () => { clearTimeout(slow); res(r.result); }; r.onerror = () => { clearTimeout(slow); p = null; rej(r.error); };
    }));
    const run = async (store, mode, fn) => {
      const d = await db();
      return new Promise((res, rej) => {
        const t = d.transaction(store, mode), r = fn(t.objectStore(store)); let out;
        if (r) r.onsuccess = () => { out = r.result; };
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
      });
    };
    // Files too big to put together from memory keep their pieces here if they can't be saved.
    const mem = { media: new Map(), parts: new Map() }, key = (s, v) => s === 'media' ? v.id : v.k;
    const off = new URLSearchParams(location.search).has('nosave');   // &nosave=1 tests a browser that never saves
    // Safari's storage sometimes never answers. Nothing waits for it for ever: a slow answer
    // counts as "no", and storage is opened afresh and tried again 10 s later.
    let restUntil = 0;
    const resting = () => off || Date.now() < restUntil;
    const timed = (q, ms) => new Promise((res, rej) => {
      const t = setTimeout(() => {
        restUntil = Date.now() + 10000;
        const old = p; p = null; old?.then(d => d.close(), () => { });
        rej(new Error('storage did not answer'));
      }, ms);
      q.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
    });
    const idb = (fn, fallback, ms = 6000) => resting() ? Promise.resolve(fallback()) : timed(fn(), ms).catch(fallback);
    return {
      /** Saves on the device. Gives '' when saved, or why not. */
      keep: (s, v, ms) => resting() ? Promise.resolve('storage did not answer') : timed(run(s, 'readwrite', x => x.put(v)), ms).then(() => '', e => { console.warn('Wireless screen: not saved', e); return e?.name === 'QuotaExceededError' ? 'full' : String(e?.message || e?.name || 'no reason given'); }),
      get: (s, k) => mem[s].has(k) ? Promise.resolve(mem[s].get(k)) : idb(() => run(s, 'readonly', x => x.get(k)), () => undefined),
      hold: (s, v) => { mem[s].set(key(s, v), v); },
      drop: (s, k) => { mem[s].delete(k); },
      del: (s, k) => { mem[s].delete(k); return idb(() => run(s, 'readwrite', x => x.delete(k)), () => undefined); },
      keys: s => idb(() => run(s, 'readonly', x => x.getAllKeys()), () => []).then(ks => [...new Set([...(ks || []), ...mem[s].keys()])]),
      clear: s => { mem[s].clear(); return idb(() => run(s, 'readwrite', x => x.clear()), () => undefined); }
    };
  })();

  const urls = new Map();         // media id -> object URL
  const saved = new Set();        // media ids really saved on this device (still here after a reload)
  async function urlFor(id) {
    if (urls.has(id)) return urls.get(id);
    const r = await DB.get('media', id).catch(() => null); if (!r) return null;
    const got = r.blob || (r.data && new Blob([r.data], { type: r.type || '' }));
    if (!await readable(got, r.size)) { await DB.del('media', id).catch(() => { }); return null; }   // saved badly: ask for it again
    saved.add(id);
    if (urls.has(id)) return urls.get(id);
    // Give the file its type again: iPhones won't play a video whose type is missing
    const b = r.type && got.type !== r.type ? new Blob([got], { type: r.type }) : got;
    const u = URL.createObjectURL(b); urls.set(id, u); return u;
  }
  /** Can the saved file really be read? (Safari can keep an entry whose data is gone.) */
  async function readable(b, size) {
    try {
      if (!b || !b.size || (size && b.size !== size)) return false;
      const ends = Promise.all([b.slice(0, 16).arrayBuffer(), b.slice(-16).arrayBuffer()]);
      const [x, y] = await Promise.race([ends, new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 5000))]);
      return x.byteLength > 0 && y.byteLength > 0;
    } catch (e) { return false; }
  }
  DB.keys('media').then(ks => ks.forEach(urlFor)).catch(() => { });

  /* ---------- state ---------- */
  let link = null, relayUp = false, heardAt = 0, startedAt = Date.now();
  let layout = null, frame = null, ep = '', seq = 0, rev = 0;
  let pc = null, sess = '', ctl = null, med = null, rtc = 'waiting', remoteSet = false, pending = [];
  let manifest = [], rx = null, writes = Promise.resolve(), progress = null, saveErr = '';
  let clk = [], relayClk = [];    // clock samples: [offset, rtt] over the direct link; offsets over the relay
  const missing = new Set();
  const tracks = new Map();       // live stream: transceiver mid -> { stream, track }
  let smap = {}, sinfo = null, rxStat = null, rxSent = '';   // mid -> box id; { w, h, fps } sent; what we receive
  const live = () => layout?.send === 'stream';

  const up = m => link && link.send(`p/${PID}/up`, Object.assign({ dev: DEV }, m));
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const size = () => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio || 1, fs: isFs() });
  // hello also lists (up to 100) media saved here, so the operator knows what this screen can show even without the direct link
  // (an iPad calls itself a Mac: say it's an iPad)
  const UA = navigator.userAgent + (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1 ? ' iPad' : '');
  function hello() { up(Object.assign({ t: 'hello', ua: UA, sess, have: [...urls.keys()].slice(0, 100) }, size())); }

  link = Relay.join(ROOM, onRelay, ok => { relayUp = ok; if (ok) hello(); ui(); }, { subs: [`p/${PID}/down`] });
  setInterval(() => { if (relayUp) hello(); }, 4000);
  addEventListener('pagehide', () => up({ t: 'bye' }));

  /** The Standby AV computer's clock, as best we know it. */
  function mainNow() {
    if (clk.length) { const best = clk.reduce((a, b) => (b[1] < a[1] ? b : a)); return devNow() + best[0]; }
    if (relayClk.length) return devNow() + Math.max(...relayClk);
    return devNow();
  }

  function accept(m) {
    if (m.ep && m.ep !== ep) { ep = m.ep; seq = 0; rev = 0; relayClk = []; }
    heardAt = Date.now();
  }
  function onLayout(m) { accept(m); if (m.rev < rev) return; rev = m.rev; layout = m; ui(); }
  function onFrame(m, viaRelay) {
    accept(m);
    if (viaRelay) { relayClk.push(m.at - devNow()); if (relayClk.length > 20) relayClk.shift(); }
    if (m.seq <= seq) return;
    seq = m.seq; frame = m;
    draw();   // at once, not at the next animation frame: GO shows sooner
  }

  function onRelay(type, m) {
    if (m.t === 'layout') onLayout(m);
    else if (m.t === 'frame') onFrame(m, true);
    else if (m.t === 'sig' && m.dev === DEV) onSig(m);
  }

  /* ---------- the direct link ---------- */
  function closePc() { try { pc?.close(); } catch (e) { } pc = ctl = med = null; rx = null; tracks.clear(); smap = {}; rxStat = null; }
  const NO_RTC = qs.get('rtc') === 'off';   // for testing: behave as if the network blocks the direct link
  async function onSig(m) {
    if (NO_RTC && !m.failed) return;
    try {
      if (m.failed) { if (!sess || m.sess === sess) { closePc(); rtc = 'failed'; ui(); } return; }
      if (m.sdp && m.sdp.type === 'offer' && pc && m.sess === sess) {
        // A new offer on the same link (live-stream video tracks added): answer it, keep everything
        if (pc.signalingState !== 'stable') return;
        await pc.setRemoteDescription(m.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        up({ t: 'sig', sess, sdp: pc.localDescription.toJSON() });
      } else if (m.sdp && m.sdp.type === 'offer') {
        closePc();
        sess = m.sess; remoteSet = false; pending = []; rtc = 'connecting'; ui();
        const my = sess, p = new RTCPeerConnection({ iceServers: ICE });
        pc = p;
        p.onicecandidate = e => { if (e.candidate && sess === my) up({ t: 'sig', sess: my, ice: e.candidate.toJSON() }); };
        p.onconnectionstatechange = () => {
          if (sess !== my) return;
          if (p.connectionState === 'failed') { rtc = 'failed'; closePc(); ui(); }
          else if (p.connectionState === 'disconnected' || p.connectionState === 'closed') { if (rtc === 'connected') { rtc = 'lost'; ui(); } }
        };
        p.ontrack = e => {   // live stream: one video track per box (which box: the "streams" message)
          if (sess !== my || e.track.kind !== 'video') return;
          const mid = e.transceiver?.mid ?? e.track.id;
          tracks.set(String(mid), { stream: new MediaStream([e.track]), track: e.track });
          e.track.addEventListener('ended', () => { if (tracks.get(String(mid))?.track === e.track) tracks.delete(String(mid)); });
          draw();
        };
        p.ondatachannel = e => { if (sess !== my) return; if (e.channel.label === 'ctl') setupCtl(e.channel); else if (e.channel.label === 'media') setupMedia(e.channel); };
        await p.setRemoteDescription(m.sdp); remoteSet = true;
        for (const c of pending.splice(0)) await p.addIceCandidate(c).catch(() => { });
        await p.setLocalDescription(await p.createAnswer());
        up({ t: 'sig', sess: my, sdp: p.localDescription.toJSON() });
      } else if (m.ice && m.sess === sess && pc) {
        if (remoteSet) await pc.addIceCandidate(m.ice).catch(() => { }); else pending.push(m.ice);
      }
    } catch (e) { console.warn('Wireless screen: signalling', e); }
  }

  const send = m => { if (ctl?.readyState === 'open') { try { ctl.send(JSON.stringify(m)); } catch (e) { } } };
  function setupCtl(ch) {
    ctl = ch;
    ch.onopen = () => { rtc = 'connected'; clk = []; ui(); ping(); send(Object.assign({ t: 'status' }, size())); hello(); };
    ch.onclose = () => { if (ctl === ch) { rtc = 'lost'; ctl = null; ui(); } };
    ch.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'frame') onFrame(m, false);
      else if (m.t === 'layout') onLayout(m);
      else if (m.t === 'pong') { const t = devNow(), rtt = t - m.a; clk.push([m.b - (m.a + rtt / 2), rtt]); if (clk.length > 10) clk.shift(); }
      else if (m.t === 'manifest') { manifest = m.files || []; sendHave(); }
      else if (m.t === 'streams') { smap = m.boxes || {}; sinfo = { w: m.w, h: m.h, fps: m.fps }; draw(); }
    };
    if (ch.readyState === 'open') ch.onopen();
  }
  let pings = 0;
  function ping() { if (ctl?.readyState !== 'open') return; send({ t: 'ping', a: devNow() }); pings++; setTimeout(ping, pings < 8 ? 500 : 10000); }

  /* ---------- receiving media ---------- */
  async function sendHave() {
    const files = {};
    const parts = await DB.keys('parts').catch(() => []);
    const pieces = new Map();
    for (const k of parts) { const i = k.lastIndexOf('|'), id = k.slice(0, i); if (!pieces.has(id)) pieces.set(id, new Set()); pieces.get(id).add(+k.slice(i + 1)); }
    for (const f of manifest) {
      if (await urlFor(f.id)) { files[f.id] = f.size; continue; }
      const s = pieces.get(f.id); if (!s) continue;
      let n = 0; while (s.has(n)) n++;
      if (n * PIECE >= f.size) { if (await assemble(f).catch(() => false)) files[f.id] = f.size; }
      else if (n) files[f.id] = n * PIECE;
    }
    send({ t: 'have', files });
    tellSaved(true);
    ui();
  }

  function setupMedia(ch) {
    med = ch; ch.binaryType = 'arraybuffer';
    ch.onmessage = e => {
      if (typeof e.data === 'string') {
        let m; try { m = JSON.parse(e.data); } catch (x) { return; }
        if (m.t === 'file') { rx = { id: m.id, size: m.size, type: m.type, name: m.name, off: m.from, buf: [], bytes: 0, n: Math.round(m.from / PIECE) }; progress = { name: m.name, bytes: m.from, size: m.size }; ui(); }
        else if (m.t === 'end' && rx && rx.id === m.id) { const r = rx; rx = null; flush(r, true); }
        return;
      }
      const b = new Uint8Array(e.data), il = b[0], id = dec.decode(b.subarray(1, 1 + il));
      const off = new DataView(e.data, 1 + il, 8).getFloat64(0), data = b.subarray(1 + il + 8);
      if (!rx || rx.id !== id) return;
      if (off !== rx.off + rx.bytes) { rx = null; sendHave(); return; }   // out of step: start that file again from what's saved
      rx.buf.push(data); rx.bytes += data.length;
      if (rx.bytes >= PIECE) flush(rx, false);
    };
  }

  // The file arriving now is also held in memory, up to this size, so it can be put
  // together even if the device's storage is slow, full or not answering.
  const HOLD = 400 * 1024 * 1024;
  function flush(r, last) {
    const n = r.n, end = r.off + r.bytes, data = new Uint8Array(r.bytes);
    let at = 0; for (const b of r.buf) { data.set(b, at); at += b.length; }
    r.buf = []; r.off = end; r.bytes = 0; r.n++;
    if (data.length && r.size <= HOLD) (r.pieces ||= new Map()).set(n, data);
    writes = writes.then(async () => {
      if (data.length) {
        const v = { k: r.id + '|' + n, id: r.id, n, data };
        if (await DB.keep('parts', v, 5000) && r.size > HOLD) DB.hold('parts', v);
      }
      send({ t: 'got', id: r.id, bytes: end });
      if (progress && progress.name === r.name) { progress.bytes = end; uiSoon(); }
      if (last) {
        const ok = await assemble(r);
        if (ok) { saveErr = ''; send({ t: 'done', id: r.id, size: r.size }); } else send({ t: 'fail', id: r.id, why: 'the file arrived damaged' });
        progress = null; ui();
      }
    }).catch(e => { saveErr = 'Can’t hold pictures and videos on this device (' + (e?.name || e?.message || 'no reason given') + '). It may be out of space or memory.'; send({ t: 'fail', id: r.id, why: saveErr }); progress = null; ui(); });
  }

  /** Puts a file's pieces together, checks it, and makes it ready to show. Saving the whole
   *  file on the device comes after that, so a slow or failed save never holds up the show. */
  async function assemble(f) {
    const count = Math.max(1, Math.ceil(f.size / PIECE)), bits = [];
    for (let n = 0; n < count; n++) {
      let b = f.pieces?.get(n);
      if (!b) { const p = await DB.get('parts', f.id + '|' + n); b = p?.data || p?.blob; }
      if (!b) { await dropParts(f.id, count); return false; }
      bits.push(b);
    }
    const blob = new Blob(bits, { type: f.type || '' });
    let ok = blob.size === f.size;
    if (ok && blob.size <= 64 * 1024 * 1024 && crypto.subtle) {   // media ids start with the file's SHA-256
      const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map(x => x.toString(16).padStart(2, '0')).join('');
      ok = f.id.startsWith(h.slice(0, 24)) || !/^[0-9a-f]{24}/.test(f.id);
    }
    if (!ok) { await dropParts(f.id, count); return false; }
    const old = urls.get(f.id); if (old) URL.revokeObjectURL(old);
    urls.set(f.id, URL.createObjectURL(blob));
    f.pieces = null;
    save({ id: f.id, name: f.name, type: f.type, size: f.size, blob }, count);
    return true;
  }
  async function dropParts(id, count) { for (let n = 0; n < count; n++) { DB.drop('parts', id + '|' + n); await DB.del('parts', id + '|' + n).catch(() => { }); } }

  /** Saves finished files, one at a time, and tries again when it doesn't work. The pieces
   *  are deleted only once the whole file is saved and can be read back: Safari loses a file
   *  made of pieces that are deleted first. */
  const toSave = [];              // { rec, count, tries, at }
  let saveBusy = false, saveFail = '', asked = false;
  function save(rec, count) {
    if (!asked) { asked = true; navigator.storage?.persist?.().catch(() => { }); }   // ask the browser not to clear them out
    toSave.push({ rec, count, tries: 0, at: 0 }); saveNext();
  }
  async function saveNext() {
    if (saveBusy) return;
    const i = toSave.findIndex(x => x.at <= Date.now()); if (i < 0) return;
    saveBusy = true;
    const x = toSave.splice(i, 1)[0], { rec, count } = x;
    try {
      // Every other try saves the plain bytes instead: some Safari versions only manage that
      const plain = x.tries % 2 === 1 && rec.size <= 200 * 1024 * 1024;
      const v = plain ? { id: rec.id, name: rec.name, type: rec.type, size: rec.size, data: await rec.blob.arrayBuffer() } : rec;
      let why = await DB.keep('media', v, 45000);
      if (!why) {
        const back = await DB.get('media', rec.id).catch(() => null);
        const b = back && (back.blob || (back.data && new Blob([back.data])));
        if (!await readable(b, rec.size)) { why = 'it could not be read back'; await DB.del('media', rec.id).catch(() => { }); }
      }
      if (!why) {
        saved.add(rec.id); saveFail = '';
        // Use the saved copy, unless it's on screen now: frees the memory
        const u = urls.get(rec.id);
        if (!plain && u && ![...document.querySelectorAll('video,img')].some(y => y.src === u)) { urls.delete(rec.id); if (await urlFor(rec.id)) URL.revokeObjectURL(u); else urls.set(rec.id, u); }
        await dropParts(rec.id, count);
      } else {
        saveFail = why; x.tries++;
        if (x.tries < 8) { x.at = Date.now() + Math.min(60000, 6000 * x.tries); toSave.push(x); } else await dropParts(rec.id, count);
      }
    } catch (e) { console.warn('Wireless screen: saving', e); }
    finally { saveBusy = false; tellSaved(); uiSoon(); setTimeout(saveNext, 0); }
  }
  setInterval(saveNext, 2000);

  /** Tells the Standby AV computer how many of the show's files are saved here for good. */
  let toldSaved = '';
  function tellSaved(force) {
    const n = manifest.filter(f => saved.has(f.id)).length, m = { saved: n, saving: toSave.length + (saveBusy ? 1 : 0), saveErr: n < manifest.length ? saveFail : '' };
    const sig = JSON.stringify(m);
    if (!force && sig === toldSaved) return;
    toldSaved = sig; send(Object.assign({ t: 'status' }, m, size()));
  }

  /* ---------- drawing ---------- */
  const shown = new Map();   // iid -> opacity on screen (smoothed between messages)
  let boShown = null, lastT = performance.now();
  // Over the direct link frames come 30 a second, so little smoothing; over the relay about 8 a second
  const smooth = (cur, target, dt) => (cur == null || Math.abs(target - cur) > 0.34) ? target : cur + (target - cur) * Math.min(1, dt / (rtc === 'connected' ? 0.03 : 0.1));

  function build(dt) {
    missing.clear();
    if (!layout || !layout.output) return { boxes: [], blackout: 1 };
    if (live()) return buildLive();
    const f = frame, now = mainNow(), boxes = new Map((f?.boxes || []).map(b => [b.id, b]));
    const el = f ? Math.max(0, (now - f.at) / 1000) : 0, seen = new Set();
    const out = layout.surfaces.map(sf => {
      const b = boxes.get(sf.id);
      const items = (b?.items || []).map(it => {
        const x = Object.assign({}, it);
        if (it.content === 'media') { const u = urls.get(it.media); if (!u) { missing.add(it.media); return null; } x.url = u; }
        if (it.isMovie && it.playing && it.pos != null) { x.pos = it.pos + el * (it.rate || 1); if (it.hi != null && x.pos > it.hi) x.pos = it.hi; }
        if (it.t != null && it.run) x.t = it.t + el;
        x.opacity = smooth(shown.get(it.iid), it.opacity, dt); shown.set(it.iid, x.opacity); seen.add(it.iid);
        return x;
      }).filter(Boolean);
      return { surface: sf, items, grid: !!b?.grid };
    });
    for (const k of shown.keys()) if (!seen.has(k)) shown.delete(k);
    boShown = smooth(boShown, f ? f.bo : 0, dt);
    return { output: { id: layout.output.id, name: layout.output.name, screen: 'wireless' }, boxes: out, blackout: boShown };
  }
  /* Live stream: each box shows its video track, stretched over the box (the computer drew it the
     shape of this screen), with blackout and brightness already in the picture. */
  function streamOf(boxId) {
    for (const mid in smap) if (smap[mid] === boxId && tracks.has(mid)) return tracks.get(mid).stream;
    return null;
  }
  const LIVE_ITEM = { content: 'camera', isMovie: false, fit: 'stretch', view: { zoom: 1, x: 0, y: 0 }, rotate: 0, flipH: false, flipV: false,
    bright: 1, contrast: 1, sat: 1, tint: null, tintAmt: 0, blur: 0, invert: 0, sepia: 0, hue: 0, shape: 'none', vignette: 0, crop: null };
  function buildLive() {
    const boxes = new Map((frame?.boxes || []).map(b => [b.id, b]));
    const out = layout.surfaces.map(sf => {
      const b = boxes.get(sf.id), st = streamOf(sf.id);
      // The video stays in the page while the box is empty (opacity 0), so it never has to start again
      const items = st ? [Object.assign({ iid: 'live-' + sf.id, stream: st, opacity: b?.on ? 1 : 0 }, LIVE_ITEM)] : [];
      return { surface: Object.assign({}, sf, { brightness: 1 }), items, grid: !!b?.grid };
    });
    return { output: { id: layout.output.id, name: layout.output.name, screen: 'wireless' }, boxes: out, blackout: 0 };
  }

  /* What the live stream brings in: size and frames a second, for this panel and the computer. */
  let lastDec = null;
  async function liveStats() {
    if (!live()) { rxStat = null; return; }
    let st = null;
    if (rtc !== 'connected' || !pc) st = { err: 'needs the direct link' };
    else if (!tracks.size || !Object.keys(smap).length) st = { err: 'waiting for the video…' };
    else {
      let w = 0, h = 0, dec = 0, n = 0;
      try {
        (await pc.getStats()).forEach(r => {
          if (r.type === 'inbound-rtp' && (r.kind || r.mediaType) === 'video') { n++; w = Math.max(w, r.frameWidth || 0); h = Math.max(h, r.frameHeight || 0); dec += r.framesDecoded || 0; }
        });
      } catch (e) { }
      const t = performance.now();
      const prev = lastDec;
      const fps = prev && t > prev.t ? Math.max(0, (dec - prev.dec) * 1000 / (t - prev.t) / Math.max(1, Object.keys(smap).length)) : 0;
      lastDec = { t, dec };
      if (!w) { const v = document.querySelector('.item video'); if (v?.videoWidth) { w = v.videoWidth; h = v.videoHeight; } }
      st = { w, h, fps: Math.round(fps) };
      if (playBlocked) st.err = 'needs a tap on the screen to start the pictures';
      else if (!w || (prev && fps < 1 && n)) st.err = 'no pictures arriving';
    }
    rxStat = st;
    const sig = JSON.stringify(st);
    if (sig !== rxSent) { rxSent = sig; send(Object.assign({ t: 'status', stream: st }, size())); }
  }
  setInterval(() => { liveStats().then(uiSoon); }, 1000);

  window.PJ_SMOOTH = true;
  // Phones (iPhones in Low Power Mode, some Android browsers) may refuse to start a video
  // until someone touches the screen. Then a big "Tap to start" shows; any tap starts them.
  let playBlocked = false, mediaErr = '';
  const again = new Set();
  window.PJ_PLAYFAIL = e => { if (e && e.name === 'NotAllowedError' && !playBlocked) { playBlocked = true; uiSoon(); } };
  window.PJ_PLAYED = () => { if (playBlocked) { playBlocked = false; uiSoon(); } };
  window.PJ_MEDIAERR = (it, err) => {
    const f = manifest.find(x => it.url && urls.get(x.id) === it.url);
    if (f && !again.has(f.id)) {   // the copy here may be bad: get it again, once
      again.add(f.id); saved.delete(f.id); URL.revokeObjectURL(it.url); urls.delete(f.id); DB.drop('media', f.id);
      DB.del('media', f.id).catch(() => { }).then(sendHave);
      return;
    }
    mediaErr = 'This device can’t play ' + (f ? '“' + f.name + '”' : 'one of the pictures or videos') + (err?.code ? ' (error ' + err.code + ')' : '') + '. An H.264 .mp4 plays everywhere; try converting it to that.';
    uiSoon();
  };
  function playAll() { document.querySelectorAll('video').forEach(v => { if (v.paused && v.dataset.want !== '0') v.play().then(window.PJ_PLAYED, () => { }); }); }   // projector.js: keep videos in step gently (speed nudges) rather than by jumping
  function draw() {
    const t = performance.now(), dt = (t - lastT) / 1000; lastT = t;
    try { window.PJ?.render(build(dt)); } catch (e) { console.warn(e); }
  }
  (function loop() { draw(); requestAnimationFrame(loop); })();
  setInterval(() => { if (performance.now() - lastT > 40) draw(); }, 20);   // if animation frames are slowed
  setInterval(() => { if (document.hidden) return; uiSoon(); }, 1000);

  /* ---------- the panel on this screen ---------- */
  const panel = document.createElement('div');
  panel.id = 'wl';
  panel.innerHTML = `<div class="wlbox">
    <h1>Standby AV <span id="wlName"></span></h1><div id="wlShow" class="mute"></div>
    <div class="ln"><i class="dot" id="wlD1"></i><span id="wlRelay"></span></div>
    <div class="ln"><i class="dot" id="wlD2"></i><span id="wlRtc"></span></div>
    <div class="ln" id="wlMedia"></div><div class="ln" id="wlLive" hidden><i class="dot" id="wlD3"></i><span id="wlLiveT"></span></div><progress id="wlProg" max="1" hidden></progress>
    <p id="wlWarn" class="warn" hidden></p>
    <div class="btns"><button id="wlFull" class="go">Full screen</button><button id="wlHide">Hide this panel</button><button id="wlClear">Delete saved media</button></div>
    <p class="mute small">Keep this page open, plugged in, with the screen on. Tap anywhere to see this panel again. <span id="wlIos"></span></p></div>`;
  document.body.appendChild(panel);
  const tap = document.createElement('button');
  tap.id = 'wlTap'; tap.hidden = true; tap.textContent = 'Tap to start the pictures';
  document.body.appendChild(tap);
  let hidden = false;
  const wake = { lock: null };
  async function keepAwake() { try { if (!wake.lock && navigator.wakeLock) { wake.lock = await navigator.wakeLock.request('screen'); wake.lock.addEventListener('release', () => { wake.lock = null; }); } } catch (e) { } }
  keepAwake();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { keepAwake(); hello(); } });
  $('#wlFull').onclick = async e => {
    e.stopPropagation(); keepAwake();
    const el = document.documentElement;
    try { await (el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen?.()); } catch (x) { }
    if (!isFs()) { hidden = true; ui(); }   // no full screen here (iPhone): at least clear the panel away
  };
  $('#wlHide').onclick = e => { e.stopPropagation(); hidden = true; ui(); };
  $('#wlClear').onclick = async e => {
    e.stopPropagation();
    if (!confirm('Delete every picture and video saved on this device for Standby AV? They will be sent again.')) return;
    await DB.clear('media'); await DB.clear('parts'); urls.forEach(u => URL.revokeObjectURL(u)); urls.clear(); saved.clear(); toSave.length = 0; sendHave();
  };
  document.addEventListener('click', e => {
    if (playBlocked) { playBlocked = false; playAll(); ui(); return; }   // this tap starts the videos
    if (!panel.contains(e.target)) { hidden = !hidden; ui(); }
  });
  panel.addEventListener('click', playAll);
  const onFs = () => { hidden = isFs(); send(Object.assign({ t: 'status' }, size())); hello(); ui(); };
  document.addEventListener('fullscreenchange', onFs); document.addEventListener('webkitfullscreenchange', onFs);
  let rs = 0; addEventListener('resize', () => { clearTimeout(rs); rs = setTimeout(() => { send(Object.assign({ t: 'status' }, size())); hello(); }, 300); });
  if (/iPhone|iPod/.test(navigator.userAgent)) $('#wlIos').textContent = 'On an iPhone, Share → Add to Home Screen opens it without the browser bars.';

  let uiT = 0;
  function uiSoon() { if (!uiT) uiT = setTimeout(() => { uiT = 0; ui(); }, 150); }
  function ui() {
    panel.hidden = hidden;
    const t = Date.now(), fresh = t - heardAt < 12000;
    $('#wlName').textContent = layout?.output ? '· ' + layout.output.name : '';
    $('#wlShow').textContent = layout?.show ? 'Show: ' + layout.show : '';
    $('#wlD1').className = 'dot ' + (relayUp && fresh ? 'ok' : relayUp ? 'wait' : 'bad');
    $('#wlRelay').textContent = !relayUp ? 'Connecting to the relay (needs the internet)…'
      : !heardAt ? 'Waiting for Standby AV. Is the show open there, with this projector set to Wireless?'
      : !fresh ? 'Lost touch with Standby AV. Is it still open?'
      : layout && !layout.output ? 'This projector isn’t set to Wireless in the open show (or was deleted).' : 'Connected to Standby AV';
    const slow = rtc !== 'connected' && heardAt && t - startedAt > 20000;
    $('#wlD2').className = 'dot ' + (rtc === 'connected' ? 'ok' : rtc === 'failed' || slow ? 'bad' : 'wait');
    $('#wlRtc').textContent = rtc === 'connected' ? 'Direct link: connected' : rtc === 'failed' ? 'Direct link: failed' : rtc === 'lost' ? 'Direct link lost: trying again…'
      : rtc === 'connecting' ? 'Direct link: connecting…' : 'Direct link: waiting';
    const need = manifest.length, ready = manifest.filter(f => urls.has(f.id)).length;
    const keptN = manifest.filter(f => saved.has(f.id)).length;
    const lv = live(), r = rxStat;
    $('#wlLive').hidden = !lv;
    if (lv) {
      $('#wlD3').className = 'dot ' + (r && !r.err && r.w ? 'ok' : rtc === 'failed' ? 'bad' : 'wait');
      $('#wlLiveT').textContent = !r ? 'Live stream: starting…' : r.err ? 'Live stream: ' + r.err : `Live stream: receiving ${r.w}×${r.h} · ${r.fps} fps`;
    }
    $('#wlMedia').hidden = lv;
    $('#wlMedia').textContent = rtc !== 'connected' && !need ? '' : need ? `Pictures and videos: ${ready} of ${need} ready · ${keptN === need ? 'all saved on this device' : keptN + ' saved on this device'}` + (progress ? ` · receiving ${progress.name}` : '') : 'No pictures or videos needed';
    const pr = $('#wlProg');
    pr.hidden = !progress; if (progress) pr.value = progress.size ? progress.bytes / progress.size : 0;
    const warn = [];
    if (lv && (rtc === 'failed' || slow)) warn.push('This screen can’t connect directly to the Standby AV computer: the network is blocking device-to-device traffic (common on school Wi‑Fi). A live stream needs that link, so nothing shows until both are on the booth router or a phone hotspot.');
    else if (rtc === 'failed' || slow) warn.push('This screen can’t connect directly to the Standby AV computer: the network is blocking device-to-device traffic (common on school Wi‑Fi). Put both on the booth router or a phone hotspot. Text, colour and spotlight cues still show; pictures and videos can’t be sent until then.');
    if (missing.size && !lv) warn.push('A cue is showing a picture or video that isn’t saved here yet, so it shows nothing.');
    if (!lv && !saveErr && ready > keptN && saveFail) warn.push(saveFail === 'full' ? 'This device is out of space, so some files can’t be saved. They work while this page stays open. Free some space (Settings → General → Storage) to keep them.'
      : `${ready - keptN} not saved yet: ${toSave.length || saveBusy ? 'trying again…' : 'this browser won’t save them. They work while this page stays open, and copy again after a reload.'}`);
    if (saveErr) warn.push(saveErr);
    if (mediaErr) warn.push(mediaErr);
    $('#wlTap').hidden = !playBlocked;
    $('#wlWarn').hidden = !warn.length; $('#wlWarn').textContent = warn.join(' ');
    $('#wlFull').hidden = isFs();
  }
  ui();
})();
