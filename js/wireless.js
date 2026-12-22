/* Standby AV: wireless projectors, main-page side.
   A projector set to "Wireless" is shown by another device (a phone, a tablet or another
   computer) that opens projector.html?room=<ROOM>&p=<projector id>. This computer:
   - talks to it through the relay (small JSON: hello, layout, frames, WebRTC signalling),
   - opens a direct WebRTC link to it (two data channels: "ctl" for layout/frames/clock and
     "media" for files), and sends it every picture and video the show uses on that projector,
     in 16 KB chunks it saves as it goes, so a reload or a dropped link carries on where it was,
   - sends what the projector shows, up to 30 times a second while something changes, with
     clock times so videos start and stay together.
   Pictures and videos need the direct link; text, colour and spotlight work over the relay alone.
   A projector set to "Live stream" (output.send = 'stream') gets no files: js/stream.js draws each
   of its boxes into a canvas here and the canvas goes to the screen as a WebRTC video track on the
   same link (a "streams" message says which track is which box).
   Everything on the wire is in docs/protocols.md ("Wireless projectors"). */
'use strict';

const Wireless = (() => {
  const KEY = 'sav-wireless';
  const prefs = Object.assign({ room: '' }, (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } })());
  const save = () => localStorage.setItem(KEY, JSON.stringify(prefs));
  if (!prefs.room) { prefs.room = Relay.newRoom(); save(); }

  const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
  const CHUNK = 16 * 1024;          // bytes of file in one data-channel message
  const PIECE = 1024 * 1024;        // the screen saves (and acknowledges) every 1 MB
  const STALL_MS = 12000;           // no word from the screen for this long: start the file again
  const WINDOW = 8 * PIECE;         // at most this much sent and not yet saved by the screen
  const HIGH = 1024 * 1024, LOW = 256 * 1024;   // data-channel buffer limits (keeps GO quick)
  const CONNECT_MS = 15000;         // no direct link by then: call it failed
  const RETRY_MS = 30000;           // then try again this often
  const GONE_MS = 20000;            // a screen not heard from for this long is forgotten

  const EP = uid();                  // this page load: a screen resets its message counters when it changes
  let link = null, relayUp = false;
  const devs = new Map();           // device id -> device
  const outs = new Map();           // projector id -> { seq, rev, lastFrame, lastFrameAt, relayAt, layoutSig, layoutAt, frame, manifest, manifestSig }
  const metas = new Map();          // media id -> { size, type, name }
  const listeners = new Set();
  let emitT = 0;
  const emit = () => { if (emitT) return; emitT = setTimeout(() => { emitT = 0; listeners.forEach(f => f()); }, 120); };
  const clockNow = () => performance.timeOrigin + performance.now();   // the clock screens line up with

  const show = () => Engine.show;
  const wirelessOuts = () => (show()?.settings.outputs || []).filter(o => o.screen === 'wireless');
  const outOf = pid => (show()?.settings.outputs || []).find(o => o.id === pid && o.screen === 'wireless') || null;
  const devsOf = pid => [...devs.values()].filter(d => d.pid === pid);
  const isStream = pid => outOf(pid)?.send === 'stream';
  const O = pid => { let x = outs.get(pid); if (!x) { x = { seq: 0, rev: 0, lastFrameAt: 0, relayAt: 0, layoutSig: '', layoutAt: 0, frame: null, layout: null, manifestSig: '' }; outs.set(pid, x); } return x; };

  /* ---------- the relay ---------- */

  function syncLink() {
    const want = wirelessOuts().length > 0;
    if (want && !link) {
      link = Relay.join(prefs.room, onRelay, up => { relayUp = up; emit(); }, { subs: ['p/+/up'] });
    } else if (!want && link) {
      for (const d of devs.values()) closePc(d);
      devs.clear(); link.close(); link = null; relayUp = false; emit();
    }
  }
  setInterval(() => { syncLink(); housekeeping(); }, 1000);

  const down = (pid, m) => link && link.send(`p/${pid}/down`, m);

  function onRelay(type, m) {
    const pm = /^p\/([^/]+)\/up$/.exec(type); if (!pm || !m.dev) return;
    const pid = pm[1];
    if (m.t === 'bye') { const d = devs.get(m.dev); if (d) { closePc(d); devs.delete(m.dev); emit(); } return; }
    let d = devs.get(m.dev);
    if (!d || d.pid !== pid) {
      if (d) closePc(d);
      d = { id: m.dev, pid, w: 0, h: 0, seen: 0, rtc: 'none', vt: [], rxs: null, have: new Map(), queue: [], cur: null, acked: 0, waiters: [], failedAt: 0, offerAt: 0 };
      devs.set(m.dev, d);
      if (outOf(pid)) toast(`A screen joined ${outOf(pid).name}`, 2500);
    }
    d.seen = Date.now();
    if (m.t === 'hello') {
      Object.assign(d, { w: m.w | 0, h: m.h | 0, dpr: m.dpr || 1, ua: String(m.ua || '').slice(0, 80), fs: !!m.fs, theirSess: m.sess || '' });
      if (Array.isArray(m.have)) for (const id of m.have) if (typeof id === 'string' && !(+d.have.get(id) >= (metas.get(id)?.size || 1))) d.have.set(id, Number.MAX_SAFE_INTEGER);
      if (!outOf(pid)) return;
      // A screen that just arrived gets the picture now, over the relay
      if (!d.greeted) { d.greeted = true; sendLayout(pid, true); O(pid).relayAt = 0; O(pid).sig = ''; }
      if (needOffer(d)) offer(d);
      emit();
    } else if (m.t === 'sig' && m.sess === d.sess && d.pc) onSignal(d, m);
  }

  function needOffer(d) {
    if (!outOf(d.pid) || typeof RTCPeerConnection === 'undefined') return false;
    const t = Date.now();
    if (d.rtc === 'connected' && d.theirSess === d.sess) return false;
    if (d.rtc === 'connecting' && t - d.offerAt < CONNECT_MS) return false;
    if (d.rtc === 'failed' && t - d.failedAt < RETRY_MS) return false;
    if (d.rtc === 'connected' && d.theirSess !== d.sess && t - d.offerAt < 8000) return false;   // their hello may predate our offer
    return true;
  }

  /* ---------- WebRTC ---------- */

  function closePc(d) {
    if (d.pc) { try { d.pc.close(); } catch (e) { } }
    d.pc = d.ctl = d.med = null; d.cur = null; d.queue = []; d.vt = []; d.mapSig = ''; d.tuneSig = ''; d.rxs = null; d.waiters.splice(0).forEach(f => f());
    if (d.rtc !== 'failed') d.rtc = 'none';
  }

  async function offer(d) {
    closePc(d);
    const sess = uid();
    d.sess = sess; d.offerAt = Date.now(); d.rtc = 'connecting'; d.pending = []; d.remoteSet = false;
    const pc = new RTCPeerConnection({ iceServers: ICE });
    d.pc = pc;
    const ctl = pc.createDataChannel('ctl', { ordered: true });
    const med = pc.createDataChannel('media', { ordered: true });
    med.binaryType = 'arraybuffer'; med.bufferedAmountLowThreshold = LOW;
    d.ctl = ctl; d.med = med;
    if (isStream(d.pid)) { streamSize(d.pid); ensureTx(d); }   // live stream: the video tracks go in the first offer
    pc.onicecandidate = e => { if (e.candidate && d.sess === sess) down(d.pid, { t: 'sig', dev: d.id, sess, ice: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if (d.sess !== sess) return;
      const s = pc.connectionState;
      if (s === 'failed') fail(d, sess);
      else if (s === 'closed' || s === 'disconnected') { if (d.rtc === 'connected') { d.rtc = 'lost'; emit(); } }
    };
    ctl.onopen = () => {
      if (d.sess !== sess) return;
      d.rtc = 'connected'; d.failedAt = 0; emit();
      sendLayout(d.pid, true, d); sendFrameTo(d, O(d.pid).frame); sendManifest(d, true); syncStreams(d);
    };
    ctl.onclose = () => { if (d.sess === sess && d.rtc === 'connected') { d.rtc = 'lost'; d.cur = null; emit(); } };
    ctl.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } onCtl(d, m); };
    setTimeout(() => { if (d.sess === sess && d.rtc === 'connecting') fail(d, sess); }, CONNECT_MS);
    try {
      await pc.setLocalDescription(await pc.createOffer());
      down(d.pid, { t: 'sig', dev: d.id, sess, sdp: pc.localDescription.toJSON() });
    } catch (e) { fail(d, sess); }
    emit();
  }

  function fail(d, sess) {
    if (d.sess !== sess) return;
    closePc(d); d.rtc = 'failed'; d.failedAt = Date.now();
    down(d.pid, { t: 'sig', dev: d.id, sess, failed: true });
    emit();
  }

  async function onSignal(d, m) {
    try {
      if (m.sdp && m.sdp.type === 'answer') {
        if (d.pc.signalingState !== 'have-local-offer') return;   // a repeat of an answer already used
        await d.pc.setRemoteDescription(m.sdp); d.remoteSet = true;
        for (const c of d.pending.splice(0)) await d.pc.addIceCandidate(c).catch(() => { });
        afterNegotiate(d);
      } else if (m.ice) {
        if (d.remoteSet) await d.pc.addIceCandidate(m.ice).catch(() => { }); else d.pending.push(m.ice);
      }
    } catch (e) { console.warn('Wireless: signalling', e); }
  }

  const ctlSend = (d, m) => { if (d.ctl?.readyState === 'open') { try { d.ctl.send(JSON.stringify(m)); return true; } catch (e) { } } return false; };

  function onCtl(d, m) {
    switch (m.t) {
      case 'ping': ctlSend(d, { t: 'pong', a: m.a, b: clockNow() }); break;
      case 'have': {   // what the screen has saved: { id: bytes } (bytes = size when complete)
        d.have = new Map(Object.entries(m.files || {}));
        planQueue(d); pump(d); emit(); break;
      }
      case 'got': if (d.cur && d.cur.id === m.id) { timeSent(d, m.bytes - d.cur.bytes); d.cur.bytes = m.bytes; d.acked = m.bytes; d.waiters.splice(0).forEach(f => f()); emit(); } break;
      case 'done': d.have.set(m.id, metas.get(m.id)?.size ?? m.size ?? 1); if (d.cur?.id === m.id) d.cur = null; emit(); break;
      case 'fail': d.err = m.why || ''; d.have.delete(m.id); if (d.cur?.id === m.id) d.cur = null; d.retries = (d.retries || 0) + 1; if (d.retries < 5) { planQueue(d); pump(d); } emit(); break;
      case 'status': Object.assign(d, { w: m.w | 0 || d.w, h: m.h | 0 || d.h, fs: !!m.fs }); if ('stream' in m) d.rxs = m.stream || null; if ('saved' in m) { d.saved = m.saved | 0; d.saveErr = String(m.saveErr || ''); } emit(); break;
    }
  }

  /* ---------- media ---------- */

  /** Media ids the show uses on this projector, in cue order, with their names. */
  function mediaFor(pid) {
    const s = show(), m = new Map(); if (!s || isStream(pid)) return m;   // a live stream needs no files
    for (const [c] of Model.all(s)) {
      const v = c.visual;
      if (c.kind !== 'video' || !v || v.content !== 'media' || !v.file) continue;
      const sf = Projection.surfaceOf(v);
      if (sf && sf.output === pid && !m.has(v.file)) m.set(v.file, v.fileName || v.file);
    }
    return m;
  }
  async function meta(id, name) {
    if (metas.has(id)) return metas.get(id);
    const r = await Store.getMedia(id); if (!r) return null;
    const x = { size: r.blob.size, type: r.type || r.blob.type || '', name: name || r.name || id };
    metas.set(id, x); return x;
  }

  async function sendManifest(d, force) {
    const want = mediaFor(d.pid), files = [];
    for (const [id, name] of want) { const x = await meta(id, name); if (x) files.push({ id, size: x.size, type: x.type, name: x.name }); }
    const sig = JSON.stringify(files.map(f => f.id));
    if (!force && sig === d.manifestSig) return;
    d.manifestSig = sig; d.manifest = files;
    ctlSend(d, { t: 'manifest', files });
  }

  function planQueue(d) {
    d.queue = (d.manifest || []).filter(f => (+d.have.get(f.id) || 0) < f.size && f.id !== d.cur?.id).map(f => ({ ...f, from: Math.floor((+d.have.get(f.id) || 0) / PIECE) * PIECE }))
      .sort((a, b) => (a.size - a.from) - (b.size - b.from));   // least left first: most cues are ready soonest
  }

  /** Bytes the screen confirmed, for the speed over the last 30 s. */
  function timeSent(d, n) {
    const t = Date.now(); (d.marks ||= []).push([t, Math.max(0, n)]);
    while (d.marks.length > 1 && t - d.marks[0][0] > 30000) d.marks.shift();
  }
  /** Bytes a second, or 0 while there's too little to go on. */
  function rate(d) {
    const m = d.marks || []; if (m.length < 3) return 0;
    const s = (Date.now() - m[0][0]) / 1000;
    return s < 3 ? 0 : m.slice(1).reduce((x, y) => x + y[1], 0) / s;
  }

  /** The screen stopped confirming a file: ask what it has saved, and carry on from there. */
  function restart(d, f) {
    console.warn(`${d.id} went quiet during ${f.name}: starting it again`);
    d.cur = null; d.queue = [];
    setTimeout(() => sendManifest(d, true), 0);
  }

  const drained = ch => new Promise(res => { const f = () => { ch.removeEventListener('bufferedamountlow', f); res(); }; ch.addEventListener('bufferedamountlow', f); setTimeout(f, 2000); });
  const acked = d => new Promise(res => { d.waiters.push(res); setTimeout(res, 3000); });

  /** One binary chunk: [1 byte id length][id][8 bytes offset, big-endian float][data]. */
  function chunk(id, off, data) {
    const idb = new TextEncoder().encode(id), b = new Uint8Array(1 + idb.length + 8 + data.length);
    b[0] = idb.length; b.set(idb, 1); new DataView(b.buffer).setFloat64(1 + idb.length, off); b.set(data, 1 + idb.length + 8);
    return b;
  }

  async function pump(d) {
    if (d.pumping) return;
    d.pumping = true;
    const sess = d.sess, ok = () => d.sess === sess && d.med?.readyState === 'open' && !isStream(d.pid);
    try {
      while (ok() && d.queue.length) {
        const f = d.queue.shift();
        const rec = await Store.getMedia(f.id); if (!rec) continue;
        const size = rec.blob.size;
        d.cur = { id: f.id, name: f.name, bytes: f.from, size }; d.acked = f.from; emit();
        d.med.send(JSON.stringify({ t: 'file', id: f.id, size, type: f.type, name: f.name, from: f.from }));
        let off = f.from;
        while (off < size) {
          if (!ok()) return;
          let quiet = Date.now(), was = d.acked;
          while (ok() && off - d.acked >= WINDOW) {
            await acked(d);
            if (d.acked !== was) { was = d.acked; quiet = Date.now(); }
            else if (Date.now() - quiet > STALL_MS) { restart(d, f); return; }
          }
          const buf = new Uint8Array(await rec.blob.slice(off, Math.min(size, off + PIECE)).arrayBuffer());
          for (let i = 0; i < buf.length; i += CHUNK) {
            if (!ok()) return;
            if (d.med.bufferedAmount > HIGH) await drained(d.med);
            if (!ok()) return;
            d.med.send(chunk(f.id, off + i, buf.subarray(i, i + CHUNK)));
          }
          off += buf.length;
        }
        if (ok()) d.med.send(JSON.stringify({ t: 'end', id: f.id }));
        // the screen says "done" when it has saved it; move on meanwhile
      }
    } catch (e) { console.warn('Wireless: sending media', e); }
    finally { d.pumping = false; }
  }

  /* ---------- live stream (video tracks on the direct link) ---------- */

  /** The canvas size for a stream projector: the biggest screen linked to it, in real pixels, ≤ 1280 on the long side. */
  function streamSize(pid) {
    const ds = devsOf(pid).filter(d => d.w && d.h).sort((a, b) => b.w * b.h * (b.dpr || 1) ** 2 - a.w * a.h * (a.dpr || 1) ** 2);
    const d = ds[0], sz = d ? Stream.sizeFor(d.w, d.h, d.dpr) : Stream.sizeFor(...(Projection.outputSize(outOf(pid) || {}) || [1920, 1080]), 1);
    Stream.setSize(pid, sz[0], sz[1]);
    return sz;
  }
  const wantBoxes = pid => isStream(pid) ? Projection.boxesOn(pid).map(sf => sf.id) : [];

  function preferH264(tx) {   // iPhones and most phones decode H.264 in hardware
    try {
      const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
      if (!caps || !tx.setCodecPreferences) return;
      const h = caps.filter(c => /h264/i.test(c.mimeType));
      if (h.length) tx.setCodecPreferences([...h, ...caps.filter(c => !/h264/i.test(c.mimeType))]);
    } catch (e) { }
  }

  /** One sending transceiver per box (reused when boxes change). True if any had to be added (needs a new offer). */
  function ensureTx(d, want = wantBoxes(d.pid)) {
    if (!d.pc) return false;
    let added = false;
    want.forEach((box, i) => {
      const tr = Stream.comp(d.pid, box).track;
      const v = d.vt[i];
      if (!v) {
        const tx = d.pc.addTransceiver(tr, { direction: 'sendonly' });
        preferH264(tx);
        d.vt.push({ tx, box, track: tr }); added = true;
      } else if (v.box !== box || v.track !== tr) { v.box = box; v.track = tr; v.tx.sender.replaceTrack(tr).catch(() => { }); }
    });
    for (let i = want.length; i < d.vt.length; i++) { const v = d.vt[i]; if (v.box || v.track) { v.box = null; v.track = null; v.tx.sender.replaceTrack(null).catch(() => { }); } }
    return added;
  }

  function syncStreams(d) {
    if (d.rtc !== 'connected' || !d.pc) return;
    if (!isStream(d.pid) && !d.vt.length) return;
    if (ensureTx(d)) renegotiate(d);
    else {
      // An offer whose answer got lost on the relay: send it again
      if (d.pc.signalingState === 'have-local-offer' && Date.now() - (d.renegoAt || 0) > 8000) { d.renegoAt = Date.now(); down(d.pid, { t: 'sig', dev: d.id, sess: d.sess, sdp: d.pc.localDescription.toJSON() }); }
      sendMap(d); tune(d);
    }
  }

  /** A new offer on the same link (same sess): the screen answers it without dropping anything. */
  async function renegotiate(d) {
    const pc = d.pc, sess = d.sess;
    if (!pc || pc.signalingState !== 'stable') { d.renego = true; return; }
    d.renego = false;
    try {
      await pc.setLocalDescription(await pc.createOffer());
      if (d.sess !== sess) return;
      d.renegoAt = Date.now();
      down(d.pid, { t: 'sig', dev: d.id, sess, sdp: pc.localDescription.toJSON() });
    } catch (e) { console.warn('Wireless: new offer', e); }
  }
  function afterNegotiate(d) {
    sendMap(d); tune(d);
    if (d.renego) renegotiate(d);
  }

  /** Tells the screen which video track (by transceiver mid) is which box. */
  function sendMap(d) {
    const [w, h] = Stream.size(d.pid), boxes = {};
    for (const v of d.vt) if (v.box && v.tx.mid != null) boxes[v.tx.mid] = v.box;
    const m = { t: 'streams', w, h, fps: Stream.FPS, boxes };
    const sig = JSON.stringify(m);
    if (sig === d.mapSig) return;
    if (ctlSend(d, m)) d.mapSig = sig;
  }

  /** Encoder settings: about 5 Mbps for 1280×720 (scaled by pixels, 1.5–6 Mbps), 30 fps, never scaled down on purpose. */
  async function tune(d) {
    const [w, h] = Stream.size(d.pid);
    const br = Math.round(clamp(w * h / 921600 * 5e6, 1.5e6, 6e6));
    const sig = br + ':' + d.vt.map(v => v.tx.mid + (v.box ? '+' : '-')).join(',');
    if (sig === d.tuneSig) return;
    d.tuneSig = sig;
    for (const v of d.vt) {
      const sn = v.tx.sender, p = sn.getParameters();
      if (!p.encodings || !p.encodings.length) { d.tuneSig = ''; continue; }   // not negotiated yet
      Object.assign(p.encodings[0], { maxBitrate: br, maxFramerate: Stream.FPS, scaleResolutionDownBy: 1 });
      p.degradationPreference = 'balanced';
      try { await sn.setParameters(p); }
      catch (e) {   // a browser that doesn't take degradationPreference here
        try { const q = sn.getParameters(); Object.assign(q.encodings[0], { maxBitrate: br, maxFramerate: Stream.FPS, scaleResolutionDownBy: 1 }); await sn.setParameters(q); }
        catch (x) { console.warn('Wireless: encoder settings', x); }
      }
    }
  }

  /* ---------- what the projector shows ---------- */

  function layoutOf(o) {
    const sfs = Projection.boxesOn(o.id).map(sf => ({ id: sf.id, name: sf.name, corners: sf.corners, masks: (sf.masks || []).map(m => ({ points: m.points })), brightness: sf.brightness ?? 1, blend: sf.blend || null }));
    return { output: { id: o.id, name: o.name }, send: o.send === 'stream' ? 'stream' : 'files', show: show()?.name || '', surfaces: sfs };
  }

  function sendLayout(pid, force, onlyTo) {
    const o = outOf(pid), X = O(pid);
    const lay = o ? layoutOf(o) : { output: null };
    const sig = JSON.stringify(lay), t = Date.now();
    if (!force && sig === X.layoutSig && t - X.layoutAt < 5000) return;
    if (!force && sig !== X.layoutSig && t - X.layoutAt < 50) return;   // dragging a corner: at most 20 a second
    if (sig !== X.layoutSig) { X.rev++; if (o) for (const d of devsOf(pid)) syncStreams(d); }
    X.layoutSig = sig; X.layoutAt = t; X.layout = lay;
    const m = Object.assign({ t: 'layout', ep: EP, rev: X.rev }, lay);
    const ds = onlyTo ? [onlyTo] : devsOf(pid);
    let viaRelay = !onlyTo && (force || ds.some(d => d.rtc !== 'connected') || t - (X.layoutRelayAt || 0) > 5000);
    for (const d of ds) if (!ctlSend(d, m)) viaRelay = true;
    if (viaRelay && (!onlyTo || onlyTo.rtc !== 'connected')) { X.layoutRelayAt = t; down(pid, m); }
  }

  const r3 = v => Math.round(v * 1000) / 1000, r4 = v => Math.round(v * 10000) / 10000;
  function wireItem(it) {
    if (it.content === 'camera') return null;   // a live camera can't go to a wireless screen (yet)
    const x = {};
    for (const k in it) if (k !== 'url' && k !== 'stream' && k !== 'file' && it[k] !== null && it[k] !== undefined && it[k] !== '') x[k] = it[k];
    if (it.content === 'media') x.media = it.file;
    x.opacity = r3(it.opacity);
    if (it.pos != null) x.pos = r3(it.pos);
    if (it.t != null) x.t = r3(it.t);
    if (it.view) x.view = { zoom: r4(it.view.zoom), x: r4(it.view.x), y: r4(it.view.y) };
    if (it.spot) x.spot = { x: r4(it.spot.x), y: r4(it.spot.y), size: r4(it.spot.size) };
    return x;
  }

  /** Called by Projection about 60 times a second for each wireless projector. */
  function frame(o, st) {
    const ds = devsOf(o.id); if (!ds.length) return;
    sendLayout(o.id, false);
    const X = O(o.id), t = Date.now(), live = o.send === 'stream';
    // Live stream: draw the boxes into their canvases (30 a second); frames then carry no items,
    // only whether each box has something up ("on") and the test grid
    if (live && ds.some(d => d.rtc === 'connected')) Stream.draw(o, st);
    const boxes = (st.boxes || []).filter(Boolean).map(b => live ? { id: b.surface.id, grid: !!b.grid, on: (b.items || []).length ? 1 : 0, items: [] }
      : { id: b.surface.id, grid: !!b.grid, items: (b.items || []).map(wireItem).filter(Boolean) });
    const bo = r3(st.blackout || 0);
    const sig = JSON.stringify([bo, boxes.map(b => [b.id, b.grid, b.on, b.items.map(i => Object.assign({}, i, { pos: 0, t: 0 }))])]);
    const moving = boxes.some(b => b.items.some(i => (i.isMovie && i.playing) || (i.motion && i.motion !== 'none' && i.run)));
    const changed = sig !== X.sig;
    const due = changed ? t - X.lastFrameAt >= 33 : t - X.lastFrameAt >= (moving ? 500 : 1000);
    if (!due) return;
    X.sig = sig; X.lastFrameAt = t;
    const f = { t: 'frame', ep: EP, seq: ++X.seq, at: clockNow(), bo, boxes };
    X.frame = f;
    const direct = ds.filter(d => d.rtc === 'connected');
    for (const d of direct) sendFrameTo(d, f);
    // Screens without a direct link get it over the relay: at most 8 a second, and every 2 s when still
    if (direct.length < ds.length && (changed ? t - X.relayAt >= 125 : t - X.relayAt >= 2000)) { X.relayAt = t; down(o.id, f); }
    else if (direct.length < ds.length && changed) X.relayDirty = true;
  }
  function sendFrameTo(d, f) { if (f) ctlSend(d, f); }

  /* ---------- upkeep ---------- */

  function housekeeping() {
    const t = Date.now();
    // Live-stream canvases: one per box of each stream projector that has a screen linked
    const keep = new Set();
    for (const o of wirelessOuts()) if (o.send === 'stream' && devsOf(o.id).some(d => d.rtc === 'connected')) {
      streamSize(o.id);
      for (const sf of Projection.boxesOn(o.id)) keep.add(o.id + '|' + sf.id);
    }
    for (const d of devs.values()) if (d.rtc === 'connected') syncStreams(d);
    Stream.prune(keep); Stream.keepTicking(keep.size > 0);
    for (const d of [...devs.values()]) {
      if (t - d.seen > GONE_MS && d.rtc !== 'connected') { closePc(d); devs.delete(d.id); emit(); continue; }
      if (!outOf(d.pid)) { if (d.pc) closePc(d); continue; }
      if (d.rtc === 'connected') { sendManifest(d, false); if (!d.pumping && d.queue.length) pump(d); }
      if (needOffer(d) && t - d.seen < 10000) offer(d);
    }
    // A change that waited for the relay's rate limit goes out now
    for (const o of wirelessOuts()) { const X = O(o.id); if (X.relayDirty && X.frame && t - X.relayAt >= 125) { X.relayDirty = false; X.relayAt = t; down(o.id, X.frame); } }
    // Projectors no longer wireless (or gone): tell their screens
    for (const pid of new Set([...devs.values()].map(d => d.pid))) if (!outOf(pid) && t - (O(pid).goneAt || 0) > 5000) { O(pid).goneAt = t; down(pid, { t: 'layout', ep: EP, rev: ++O(pid).rev, output: null, show: show()?.name || '' }); }
  }

  /* A cue that's about to show a picture a wireless screen hasn't got yet: say so when it fires. */
  Engine.onFire(c => {
    for (const [x] of Model.walk([c])) {
      const v = x.visual; if (x.kind !== 'video' || v?.content !== 'media' || !v.file) continue;
      const sf = Projection.surfaceOf(v), o = sf && outOf(sf.output); if (!o || o.send === 'stream') continue;
      for (const d of devsOf(o.id)) if (!hasAll(d, [v.file])) toast(`${o.name}: the wireless screen hasn’t got “${v.fileName || 'the file'}” yet, so it shows nothing`, 5000);
    }
  });

  const hasAll = (d, ids) => ids.every(id => { const x = metas.get(id), h = +d.have.get(id) || 0; return x ? h >= x.size : h > 0 && !d.queue.some(q => q.id === id) && d.cur?.id !== id; });

  /* ---------- status, for the projection window and the pre-show check ---------- */

  /** " · 0.3 MB/s · about 6 min left" */
  function speedWords(i) {
    if (!(i.rate > 0)) return '';
    const m = i.left / 60;
    return ` · ${(i.rate / 1e6).toFixed(1)} MB/s · ${m < 1 ? 'less than a minute' : 'about ' + Math.ceil(m) + ' min'} left`;
  }
  function devInfo(d) {
    const files = d.manifest || [...mediaFor(d.pid)].map(([id, name]) => { if (!metas.has(id)) meta(id, name); return { id, size: metas.get(id)?.size || 1, name }; });
    const total = files.reduce((a, f) => a + (f.size || 0), 0);
    let done = 0, ready = 0;
    const missing = [];
    for (const f of files) {
      const h = Math.min(f.size, +d.have.get(f.id) || 0);
      if (f.size && h >= f.size) { ready++; done += f.size; }
      else { missing.push(f.name); done += d.cur?.id === f.id ? Math.min(f.size, d.cur.bytes) : h; }
    }
    const kind = /iPhone|Android.*Mobile/i.test(d.ua) ? 'Phone' : /iPad|Android|Tablet/i.test(d.ua) ? 'Tablet' : 'Computer';
    return { id: d.id, kind, live: isStream(d.pid), rxs: d.rxs, err: d.err || '', w: d.w, h: d.h, fs: d.fs, rtc: d.rtc, files: files.length, ready, missing, pct: total ? done / total : 1, saved: d.saved ?? null, saveErr: d.saveErr || '', rate: rate(d), left: rate(d) > 0 ? (total - done) / rate(d) : 0, cur: d.cur?.name || null, age: Date.now() - d.seen };
  }

  function devices(pid) { return devsOf(pid).filter(d => Date.now() - d.seen < GONE_MS || d.rtc === 'connected').map(devInfo); }

  function rtcWords(i) {
    return i.rtc === 'connected' ? 'direct link' : i.rtc === 'connecting' ? 'making the direct link…' : i.rtc === 'failed' ? 'no direct link (the network blocks it)' : i.rtc === 'lost' ? 'direct link lost, trying again' : 'over the relay';
  }

  /** Words for what a live-stream screen says it receives. */
  function liveWords(i) {
    if (i.rtc !== 'connected') return 'live stream: needs the direct link';
    const r = i.rxs;
    if (!r) return 'live stream: starting…';
    if (r.err) return 'live stream: ' + r.err;
    return r.w ? `live stream ${r.w}×${r.h} · ${Math.round(r.fps || 0)} fps` : 'live stream: waiting for pictures…';
  }

  function status(o) {
    if (!link) return 'Wireless';
    if (!relayUp) return 'Wireless: can’t reach the relay (check the internet)';
    const ds = devices(o.id);
    if (!ds.length) return 'Wireless: waiting for a screen to open the link';
    return 'Wireless: ' + ds.map(i => `${i.kind}${i.w ? ` ${i.w}×${i.h}` : ''}, ${rtcWords(i)}${i.live ? ', ' + liveWords(i) : ''}${i.files ? `, media ${i.ready}/${i.files}${i.ready < i.files && i.rtc === 'connected' ? ` (${Math.round(i.pct * 100)}%)` : ''}` : ''}`).join(' · ');
  }

  /** For the pre-show check: [level, title, detail] per wireless projector. */
  function check(o) {
    const ds = devices(o.id), need = mediaFor(o.id).size;
    if (!relayUp) return ['bad', `${o.name} (wireless) can’t reach the relay`, 'Check the internet connection.'];
    if (!ds.length) return ['bad', `${o.name} (wireless): no screen connected`, 'Open its link on the phone, tablet or computer (Projection → this projector).'];
    const worst = ds.map(i => {
      if (i.live) {
        if (i.rtc !== 'connected') return ['bad', `${o.name} (live stream): no direct link to the ${i.kind.toLowerCase()}`, i.rtc === 'failed' ? 'The network blocks device-to-device traffic, and a live stream needs the direct link the whole time. Put both on the booth router or a phone hotspot, or switch this projector to “Copy the files”.' : 'Still connecting. A live stream needs the direct link the whole time.'];
        if (i.rxs?.err) return ['warn', `${o.name} (live stream): ${i.rxs.err}`, 'Look at the screen: it may need a tap to start the pictures.'];
        if (!i.fs) return ['warn', `${o.name} (wireless) isn’t full screen`, 'Tap “Full screen” on that device.'];
        return ['ok', `${o.name} (live stream): ${i.kind.toLowerCase()} ready`, `${i.w}×${i.h}, ${liveWords(i)}.`];
      }
      if (need && i.rtc !== 'connected' && i.ready < i.files) return ['bad', `${o.name} (wireless): no direct link to the ${i.kind.toLowerCase()}`, i.rtc === 'failed' ? 'The network blocks device-to-device traffic. Put both on the booth router or a phone hotspot. Pictures and videos can’t be sent until then; text, colour and spotlight still work.' : 'Still connecting. Pictures and videos need the direct link.'];
      if (i.rtc === 'failed') return ['warn', `${o.name} (wireless): no direct link, but every media file is already saved there`, 'Cues will show. New or changed media can’t be sent until the two devices can reach each other (booth router or phone hotspot).'];
      if (i.ready < i.files) return ['warn', `${o.name} (wireless): ${i.files - i.ready} of ${i.files} media files not there yet (${Math.round(i.pct * 100)}%)`, 'Still sending: ' + i.missing.slice(0, 3).join(', ') + (i.missing.length > 3 ? '…' : '') + '. Those cues show nothing until it’s done.'];
      if (!i.fs) return ['warn', `${o.name} (wireless) isn’t full screen`, 'Tap “Full screen” on that device.'];
      return ['ok', `${o.name} (wireless): ${i.kind.toLowerCase()} ready`, `${i.w}×${i.h}, ${i.files} media file${i.files === 1 ? '' : 's'} saved there.`];
    });
    return worst.find(x => x[0] === 'bad') || worst.find(x => x[0] === 'warn') || worst[0];
  }

  /* ---------- the link and QR code ---------- */

  const url = pid => new URL(`projector.html?room=${prefs.room}&p=${encodeURIComponent(pid)}`, location.href).href;

  /** The link block in the projection window, for a wireless projector. */
  function linkHtml(o) {
    const u = url(o.id), local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
    return `<div class="wlink"><div class="wqr">${QR.svg(u)}</div><div class="wtxt">
      <b>Open this on the phone, tablet or computer that will show ${esc(o.name)}</b>
      <a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>
      <label class="wsend">Send pictures by <select id="wSend">
        <option value="files" ${o.send !== 'stream' ? 'selected' : ''}>Copying the files</option>
        <option value="stream" ${o.send === 'stream' ? 'selected' : ''}>Live stream</option></select></label>
      <p class="muted">${o.send === 'stream'
        ? '<b>Live stream:</b> this computer draws the picture and streams it as video. Works on any phone, but slightly softer and about 0.2 s behind, and it needs the direct link the whole time.'
        : '<b>Copying the files:</b> the sharpest picture, and once copied it keeps working if the link drops. Some phones (iPhones) may not play copied videos: then use Live stream.'}</p>
      <p class="muted">Scan the code with its camera, then tap <b>Full screen</b> there.${o.send === 'stream' ? '' : ' Pictures and videos are copied to it once, then saved there.'}
      Both need to be on a network that lets devices talk to each other (the booth router or a phone hotspot; some school Wi‑Fi blocks it).
      ${local ? '<b>This copy runs on localhost, so another device can’t open it: use the published site.</b>' : ''}</p>
      <div id="wdevs" class="wdevs"></div>
      <div><button id="wNew">New link (disconnects screens)</button></div></div></div>`;
  }
  function devsHtml(o) {
    const ds = devices(o.id);
    if (!relayUp) return '<p class="warn">Can’t reach the relay. Check the internet connection.</p>';
    if (!ds.length) return '<p class="muted">No screen has opened the link yet.</p>';
    return ds.map(i => `<div class="wdev ${i.rtc === 'failed' ? 'bad' : i.rtc === 'connected' && (i.live ? i.rxs && i.rxs.w && !i.rxs.err : i.ready === i.files) ? 'ok' : 'wait'}">
      <b>${i.kind}${i.w ? ` · ${i.w}×${i.h}` : ''}${i.fs ? ' · full screen' : ''}</b>
      <span>${rtcWords(i)}${i.live ? ' · ' + esc(liveWords(i)) : i.files ? ` · media ${i.ready} of ${i.files}${i.saved == null ? '' : i.saved >= i.files ? ', all saved on it' : `, ${i.saved} saved on it`}` : ' · no media needed'}${i.cur && !i.live ? ` · sending ${esc(i.cur)}${speedWords(i)}` : ''}</span>
      ${i.files && i.ready < i.files && i.rtc === 'connected' ? `<progress max="1" value="${i.pct.toFixed(3)}"></progress>` : ''}
      ${i.err ? `<span class="warn">${esc(i.err)}</span>` : ''}
      ${i.rtc === 'failed' ? `<span class="warn">The two devices can’t reach each other directly. Put both on the booth router or a phone hotspot. ${i.live ? 'A live stream shows nothing until then.' : 'Text, colour and spotlight cues still work; pictures and videos won’t.'}</span>` : ''}
    </div>`).join('');
  }
  let linkDraw = null;
  listeners.add(() => linkDraw && linkDraw());
  function wireLink(o, rerender) {
    linkDraw = () => { const el = $('#wdevs'); if (el && el.isConnected) el.innerHTML = devsHtml(o); else linkDraw = null; };
    linkDraw();
    const b = $('#wNew'); if (b) b.onclick = () => { newRoom(); rerender && rerender(); };
    const sel = $('#wSend');
    if (sel) sel.onchange = () => { UI.snapshot(); o.send = sel.value === 'stream' ? 'stream' : 'files'; UI.changed(false); sendLayout(o.id, true); rerender && rerender(); };
  }
  function showLink(o) { if ($('#projDlg') && !$('#projDlg').open) $('#projBtn')?.click(); }

  function newRoom() {
    prefs.room = Relay.newRoom(); save();
    for (const d of devs.values()) closePc(d);
    devs.clear();
    if (link) { link.close(); link = null; }
    syncLink(); emit();
  }

  return {
    frame, status, check, devices, url, linkHtml, wireLink, showLink, newRoom,
    get room() { return prefs.room; }, get relayUp() { return relayUp; },
    connected: pid => devsOf(pid).some(d => Date.now() - d.seen < GONE_MS || d.rtc === 'connected'),
    size(pid) { const d = devsOf(pid).filter(d => d.w && d.h).sort((a, b) => b.seen - a.seen)[0]; return d ? [d.w, d.h] : null; },
    mediaFor,
    onChange: f => listeners.add(f),
    _devs: devs
  };
})();
