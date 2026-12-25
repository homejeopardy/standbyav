/* Standby AV: phone remote, main-page side. When it's on (Settings), this computer joins a
   room on the relay, sends what's standing by and playing a few times a second, sends the
   cue list when it changes (in parts, so no message is big), and does what the phone asks:
   GO, pause, fade out all, panic, move the standby, stand by a chosen cue, switch cue list,
   pause/carry on/stop one playing cue.
   The room code and the on/off switch belong to this computer, not to the show.
   The messages are described in docs/protocols.md ("Phone remote"). */
'use strict';

const Remote = (() => {
  const KEY = 'sav-remote';
  const prefs = Object.assign({ on: false, room: '', control: true }, (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } })());
  const save = () => localStorage.setItem(KEY, JSON.stringify(prefs));
  let link = null, connected = false, lastSig = '', lastSent = 0, phones = new Map();
  let cueSig = '', cueParts = [], cueSentAt = 0, cueWanted = false, cueCheckAt = 0;
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  const PART_BYTES = 24 * 1024;   // each "cues" message stays well under the relay limit

  /** A short, stable fingerprint of a string (FNV-1a, 32 bits, base 36). */
  const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };

  /* ---------- the cue list, for the phone ---------- */

  /** Every cue in every list, depth first: { i id, l list, n num, t title, k kind, c colour (own colour or null),
      d depth, g 1 if a group, len seconds or a word, a 'auto'|'follow', f 1 if flagged, x 1 if disarmed } */
  function cueRows(show) {
    const rows = [];
    show.lists.forEach((l, li) => {
      for (const [c, , d] of (function* walk(list, depth) { for (const c of list) { yield [c, null, depth]; if (c.children) yield* walk(c.children, depth + 1); } })(l.cues, 0)) {
        const len = Model.length(c);
        const r = { i: c.id, l: li, n: c.num || '', t: Model.title(c, show), k: c.kind, d };
        if (c.color) r.c = c.color;
        if (c.children) r.g = 1;
        if (len != null) r.len = typeof len === 'number' ? Math.round(len * 10) / 10 : len;
        if (c.after && c.after !== 'go') r.a = c.after;
        if (c.flag) r.f = 1;
        if (c.armed === false) r.x = 1;
        rows.push(r);
      }
    });
    return rows;
  }

  /** Rebuilds the parts if the list changed. Returns the signature. */
  function buildCues() {
    const show = Engine.show; if (!show) { cueSig = ''; cueParts = []; return ''; }
    const rows = cueRows(show), lists = show.lists.map(l => l.name);
    const sig = hash(JSON.stringify([lists, rows]));
    if (sig === cueSig) return sig;
    cueSig = sig; cueParts = [];
    let cur = [], size = 0;
    for (const r of rows) {
      const n = JSON.stringify(r).length + 1;
      if (cur.length && size + n > PART_BYTES) { cueParts.push(cur); cur = []; size = 0; }
      cur.push(r); size += n;
    }
    cueParts.push(cur);
    cueWanted = true;
    return sig;
  }

  function sendCues() {
    if (!link || !connected || !cueSig) return;
    const show = Engine.show, lists = show.lists.map(l => l.name);
    cueParts.forEach((cues, part) => link.send('cues', { sig: cueSig, part, of: cueParts.length, lists, cues }));
    cueSentAt = Date.now(); cueWanted = false;
  }

  /* ---------- state, a few times a second ---------- */

  function state() {
    const show = Engine.show; if (!show) return { open: false, control: prefs.control };
    const top = show.cues, sb = Engine.standby && Model.find(show, Engine.standby);
    const i = sb ? top.findIndex(c => c.id === sb.id) : -1, nx = i >= 0 ? top[i + 1] : null;
    const label = c => c ? { id: c.id, num: c.num || '', title: Model.title(c, show) } : null;
    const playing = Engine.runs.filter(r => r.alive && !r.parent).map(r => {
      const t = Engine.timing(r);
      return { iid: r.iid, id: r.cue.id, num: r.cue.num || '', title: Model.title(r.cue, show), k: r.cue.kind, c: r.cue.color || null,
        el: Math.round((t.elapsed || 0) * 10) / 10, tot: t.total ?? null, loop: !!t.loop, paused: !!r.paused, delay: r.state === 'delay', stopping: !!r.stopping };
    });
    return { open: true, show: show.name, list: show.lists.length > 1 ? show.lists[show._li].name : '', li: show._li, sig: cueSig,
      standby: sb ? Object.assign(label(sb), { notes: sb.notes || '' }, Engine.standbyGone ? { gone: true } : {}) : null,
      next: label(nx), playing, paused: Engine.anyPaused, auto: Engine.autoIn, control: prefs.control };
  }

  function tick() {
    if (!link || !connected) return;
    const t = Date.now();
    if (t - cueCheckAt > 1000) { cueCheckAt = t; buildCues(); }
    if (cueWanted && t - cueSentAt > 800) sendCues();
    const st = state(), pl = st.playing || [], sig = JSON.stringify(Object.assign({}, st, { auto: st.auto != null ? Math.ceil(st.auto) : null, playing: pl.map(p => [p.iid, p.paused, p.delay, p.stopping]) }));
    if (sig !== lastSig || t - lastSent > (pl.length || st.auto != null ? 500 : 3000)) { lastSig = sig; lastSent = t; link.send('state', st); }
    for (const [id, at] of phones) if (t - at > 15000) { phones.delete(id); emit(); }
  }
  setInterval(tick, 250);

  function moveStandby(d) {
    const show = Engine.show; if (!show) return;
    const top = show.cues, i = top.findIndex(c => c.id === Engine.standby);
    const j = clamp((i < 0 ? (d > 0 ? -1 : top.length) : i) + d, 0, top.length - 1);
    if (top[j]) Engine.standby = top[j].id;
  }

  /** Stand by any cue: a cue inside a group stands by its top-level group. Switches cue list if needed. */
  function standBy(id) {
    const show = Engine.show; let c = show && Model.find(show, id); if (!c) return;
    for (let p; (p = Model.parentOf(show, c.id));) c = p;
    const li = Model.listIndexOf(show, c.id);
    if (li >= 0 && li !== show._li) { Engine.setList(li); UI.render?.(); }
    Engine.standby = c.id;
  }

  function onMessage(type, m) {
    if (m.phone) { if (!phones.has(m.phone)) { toast('Phone remote joined', 2500); } phones.set(m.phone, Date.now()); emit(); }
    if (type === 'hello') { lastSig = ''; if (m.sig !== buildCues()) cueWanted = true; tick(); return; }
    if (type !== 'cmd') return;
    if (m.action === 'cues') { cueWanted = true; cueSentAt = 0; tick(); return; }   // asking again is fine in watch-only mode
    if (!prefs.control || !Engine.show || $('#app').hidden) return;
    const run = m.iid && Engine.runs.find(r => r.iid === m.iid && r.alive);
    switch (m.action) {
      case 'go': $('#go').click(); break;
      case 'pause': Engine.togglePause(); break;
      case 'pauseAll': Engine.pauseAll(); break;
      case 'resumeAll': Engine.resumeAll(); break;
      case 'fadeAll': Engine.fadeAll(); break;
      case 'panic': Engine.panic(true); break;
      case 'prev': moveStandby(-1); break;
      case 'next': moveStandby(1); break;
      case 'standby': standBy(m.id); break;
      case 'list': if (Engine.show.lists[m.li]) { Engine.setList(m.li); UI.render?.(); } break;
      case 'pauseCue': if (run) Engine.pauseRun(run); break;
      case 'resumeCue': if (run) Engine.resumeRun(run); break;
      case 'stopCue': if (run) Engine.stop(run); break;
    }
    lastSig = ''; setTimeout(tick, 30);
  }

  function start() {
    stop();
    if (!prefs.room) { prefs.room = Relay.newRoom(); save(); }
    link = Relay.join(prefs.room, onMessage, c => { connected = c; emit(); if (c) { lastSig = ''; cueWanted = true; tick(); } });
    emit();
  }
  function stop() { if (link) link.close(); link = null; connected = false; phones.clear(); emit(); }
  if (prefs.on) setTimeout(start, 500);

  /** The address a phone opens. */
  const url = () => new URL('remote.html?room=' + prefs.room, location.href).href;

  return {
    get on() { return prefs.on; }, get room() { return prefs.room; }, get control() { return prefs.control; },
    get connected() { return connected; }, get phones() { return phones.size; }, url,
    setOn(v) { prefs.on = !!v; save(); if (v) start(); else stop(); },
    setControl(v) { prefs.control = !!v; save(); lastSig = ''; },
    newRoom() { prefs.room = Relay.newRoom(); save(); if (prefs.on) start(); emit(); },
    onChange: f => listeners.add(f),
    _cueRows: () => Engine.show ? cueRows(Engine.show) : []
  };
})();
