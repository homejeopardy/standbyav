/* Standby AV: phone remote, main-page side. When it's on (Settings), this computer joins a
   room on the relay, sends what's standing by and playing a few times a second, and does
   what the phone asks: GO, pause, fade out all, panic, move the standby.
   The room code and the on/off switch belong to this computer, not to the show. */
'use strict';

const Remote = (() => {
  const KEY = 'sav-remote';
  const prefs = Object.assign({ on: false, room: '', control: true }, (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } })());
  const save = () => localStorage.setItem(KEY, JSON.stringify(prefs));
  let link = null, connected = false, lastSig = '', lastSent = 0, phones = new Map();
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());

  function state() {
    const show = Engine.show; if (!show) return { open: false };
    const top = show.cues, sb = Engine.standby && Model.find(show, Engine.standby);
    const i = sb ? top.findIndex(c => c.id === sb.id) : -1, nx = i >= 0 ? top[i + 1] : null;
    const label = c => c ? { num: c.num || '', title: Model.title(c, show) } : null;
    const playing = Engine.runs.filter(r => r.alive && !r.parent).map(r => {
      const t = Engine.timing(r);
      return { num: r.cue.num || '', title: Model.title(r.cue, show), el: Math.round((t.elapsed || 0) * 10) / 10, tot: t.total ?? null, paused: !!r.paused, delay: r.state === 'delay' };
    });
    return { open: true, show: show.name, list: show.lists.length > 1 ? show.lists[show._li].name : '', standby: sb ? Object.assign(label(sb), { notes: sb.notes || '' }) : null,
      next: label(nx), playing, paused: Engine.anyPaused, auto: Engine.autoIn, control: prefs.control };
  }

  function tick() {
    if (!link || !connected) return;
    const st = state(), sig = JSON.stringify(Object.assign({}, st, { playing: st.playing.map(p => [p.num, p.title, p.paused, p.delay]) }));
    const t = Date.now();
    if (sig !== lastSig || t - lastSent > (st.playing.length ? 500 : 3000)) { lastSig = sig; lastSent = t; link.send('state', st); }
    for (const [id, at] of phones) if (t - at > 15000) phones.delete(id);
  }
  setInterval(tick, 250);

  function moveStandby(d) {
    const show = Engine.show; if (!show) return;
    const top = show.cues, i = top.findIndex(c => c.id === Engine.standby);
    const j = clamp((i < 0 ? (d > 0 ? -1 : top.length) : i) + d, 0, top.length - 1);
    if (top[j]) Engine.standby = top[j].id;
  }

  function onMessage(type, m) {
    if (m.phone) { if (!phones.has(m.phone)) toast('Phone remote joined', 2500); phones.set(m.phone, Date.now()); emit(); }
    if (type === 'hello') { lastSig = ''; tick(); return; }
    if (type !== 'cmd' || !prefs.control || !Engine.show || $('#app').hidden) return;
    switch (m.action) {
      case 'go': $('#go').click(); break;
      case 'pause': Engine.togglePause(); break;
      case 'fadeAll': Engine.fadeAll(); break;
      case 'panic': Engine.panic(true); break;
      case 'prev': moveStandby(-1); break;
      case 'next': moveStandby(1); break;
    }
    lastSig = ''; setTimeout(tick, 30);
  }

  function start() {
    stop();
    if (!prefs.room) { prefs.room = Relay.newRoom(); save(); }
    link = Relay.join(prefs.room, onMessage, c => { connected = c; emit(); if (c) { lastSig = ''; tick(); } });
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
    onChange: f => listeners.add(f)
  };
})();
