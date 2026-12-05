/* Standby AV: Stream Dock link.
   The "Standby AV" Stream Dock plugin runs a small server on this Mac (127.0.0.1:53700). When
   the link is on, this page connects to it, tells it what is standing by and what is playing,
   and does what the deck's keys ask (GO, panic, blackout…). It is off until switched on from the
   footer, so Chromebooks and other computers never try. */
'use strict';

const Deck = (() => {
  const PORT = 53700, KEY = 'sav-deck';
  let on = localStorage.getItem(KEY) === '1';
  let ws = null, connected = false, retry = null, lastSent = '', everConnected = false, blocked = false;
  const btn = () => $('#deckBtn');
  const BLOCKED = 'Chrome is blocking this site from reaching apps on this Mac. Click the icon at the left of the address bar, turn on “Local network access” (or “Apps on device”), then reload.';
  /* Chrome asks once before a website may talk to an app on the same computer. */
  async function checkBlocked() {
    let st = null;
    for (const name of ['loopback-network', 'local-network-access']) {
      try { st = await navigator.permissions.query({ name }); break; } catch (e) { }
    }
    const was = blocked;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);   // never gated
    blocked = !local && !!st && st.state === 'denied' && !connected;
    if (st) st.onchange = () => { checkBlocked(); if (st.state === 'granted') { clearTimeout(retry); connect(); } };
    if (blocked !== was) label();
    return blocked;
  }

  function label() {
    const b = btn(); if (!b) return;
    b.classList.toggle('on', on && connected);
    b.innerHTML = !on ? 'Stream Dock: off'
      : connected ? '<span class="dot ok"></span>Stream Dock connected'
      : blocked ? '<span class="dot bad"></span>Stream Dock: blocked by Chrome'
      : '<span class="dot warn"></span>Stream Dock: looking…';
    b.title = !on ? 'Let a Stream Dock on this Mac control Standby AV'
      : connected ? 'Click to stop listening to the Stream Dock'
      : blocked ? BLOCKED
      : 'Waiting for the Standby AV plugin in VSD Craft on this Mac. Click to turn off.';
  }

  function connect() {
    if (!on || ws) return;
    try { ws = new WebSocket('ws://127.0.0.1:' + PORT); } catch (e) { ws = null; later(); return; }
    ws.onopen = () => { connected = true; everConnected = true; blocked = false; lastSent = ''; send(); label(); };
    ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } handle(m); };
    // while Chrome blocks it, stop retrying; allowing it in Chrome reconnects (see checkBlocked)
    ws.onclose = () => { ws = null; if (connected) { connected = false; label(); } checkBlocked().then(b => { if (!b) later(); }); };
    ws.onerror = () => { };
  }
  function later() { clearTimeout(retry); if (on) retry = setTimeout(connect, everConnected ? 1500 : 4000); }

  function set(v) {
    on = v; localStorage.setItem(KEY, v ? '1' : '0');
    if (v) connect(); else { clearTimeout(retry); if (ws) { const w = ws; ws = null; connected = false; w.onclose = null; w.close(); } }
    label();
    if (v) checkBlocked().then(b => toast(b ? BLOCKED : 'Looking for the Standby AV plugin on this Mac. If Chrome asks to reach apps or devices on your network, click Allow.', 8000));
  }

  /* ---------- what the deck shows ---------- */

  let saving = false, saveError = false;
  async function saveToGitHub() {
    if (!GH.ready) { GH.openDialog(); toast('Set up GitHub first (one time), then press Save on the deck again.', 6000); return; }
    if (saving) return;
    saving = true; saveError = false; send();
    try {
      const tooBig = await GH.save(Engine.show, msg => $('#saveStatus').textContent = msg);
      toast('Saved to GitHub' + (tooBig.length ? ' (too big to upload: ' + tooBig.join(', ') + ')' : ''), 4000);
      UI.saveNow();
    } catch (e) { saveError = true; toast('Couldn’t save to GitHub: ' + e.message, 6000); }
    saving = false; send();
  }
  const numbered = show => [...Model.all(show)].map(([c]) => c).filter(c => c.num);
  function state() {
    const show = Engine.show;
    const base = { type: 'state', focused: document.hasFocus(), activated: !!navigator.userActivation?.hasBeenActive };
    if (!show || $('#app').hidden) return Object.assign(base, { show: null });
    const sb = Engine.standby && Model.find(show, Engine.standby);
    const i = show.cues.findIndex(c => c.id === Engine.standby);
    const nx = i >= 0 ? show.cues[i + 1] : null;
    const ck = Clock.view();
    const ghAt = GH.savedAt(show.id);
    const playing = Engine.playing().map(r => {
      const t = Engine.timing(r);
      return { num: r.cue.num || '', name: Model.title(r.cue, show),
        left: t.total != null ? Math.max(0, Math.ceil(t.total - t.elapsed)) : null, loop: !!t.loop, delay: r.state === 'delay' };
    });
    const running = [...new Set(Engine.runs.filter(r => r.alive).map(r => r.cue.num).filter(Boolean))];
    return Object.assign(base, {
      show: show.name,
      standby: sb ? { num: sb.num || '', name: Model.title(sb, show) } : null,
      playing, running,
      cues: numbered(show).map(c => [c.num, Model.title(c, show)]),
      blackout: Projection.blackout, rehearsal: Engine.rehearsal,
      mode: UI.mode,
      upnext: nx ? { num: nx.num || '', name: Model.title(nx, show) } : null,
      mainsDB: Math.round(Sound.prefs.mainsDB ?? 0),
      autoIn: Engine.autoIn == null ? null : Math.ceil(Engine.autoIn),
      clock: { started: ck.started, ended: ck.ended, total: ck.total, section: ck.section, name: ck.name, brk: ck.brk, left: ck.left, next: ck.next, sections: ck.sections.length },
      save: saving ? 'saving' : !GH.ready ? 'nogh' : saveError ? 'error' : ghAt >= (show.modified || 0) ? 'saved' : 'unsaved'
    });
  }
  function send() {
    if (!connected || !ws) return;
    const s = JSON.stringify(state());
    if (s === lastSent) return;
    lastSent = s;
    try { ws.send(s); } catch (e) { }
  }
  setInterval(send, 200);
  addEventListener('focus', send); addEventListener('blur', send);

  /* ---------- what the keys do ---------- */

  function byNum(n) {
    const show = Engine.show; if (!show || n == null) return null;
    n = String(n).trim().toLowerCase();
    return numbered(show).find(c => String(c.num).trim().toLowerCase() === n) || null;
  }
  function topOf(id) { const show = Engine.show; let c = Model.find(show, id), p; while ((p = Model.parentOf(show, c.id))) c = p; return c; }

  function handle(m) {
    const show = Engine.show;
    if (!show || $('#app').hidden || m.type !== 'cmd') return;
    const ui = sel => $(sel)?.click();
    switch (m.cmd) {
      case 'go': ui('#go'); break;
      case 'fadeAll': Engine.fadeAll(); break;
      case 'panic': Engine.panic(true); break;   // the deck's panic always fades, never cuts
      case 'mode': UI.setMode(m.mode === 'run' ? 'run' : 'edit'); break;
      case 'vol': { const db = clamp(Math.round((Sound.prefs.mainsDB ?? 0) + (m.delta || 0)), -60, 6); Sound.setMaster('mains', db); toast('Mains ' + (db > 0 ? '+' : '') + db + ' dB', 1200); break; }
      case 'addSound': UI.addEmpty('sound'); break;
      case 'addPicture': UI.addEmpty('picture'); break;
      case 'save': saveToGitHub(); break;
      case 'pause': Engine.togglePause(); break;
      case 'clockNext': Clock.next(); break;
      case 'clockReset': Clock.reset(); toast('Show clock reset', 2000); break;
      case 'stopAll': Engine.stopAll(true); break;
      case 'blackout': if (m.on == null || !!m.on !== Projection.blackout) ui('#boBtn'); break;
      case 'rehearsal': if (m.on == null || !!m.on !== Engine.rehearsal) ui('#rehBtn'); break;
      case 'prev': case 'next': {
        const i = show.cues.findIndex(c => c.id === Engine.standby);
        const j = clamp((i < 0 ? show.cues.length : i) + (m.cmd === 'next' ? 1 : -1), 0, show.cues.length - 1);
        Engine.standby = show.cues[j]?.id || null; break;
      }
      case 'top': Engine.standby = show.cues[0]?.id || null; break;
      case 'standby': { const c = byNum(m.num); if (c) { const li = Model.listIndexOf(show, c.id); if (li >= 0) { Engine.setList(li); UI.render(); } Engine.standby = topOf(c.id).id; } else toast('No cue numbered ' + m.num); break; }
      case 'play': case 'toggle': case 'stop': {
        const c = byNum(m.num); if (!c) { toast('No cue numbered ' + m.num); break; }
        const runs = Engine.runs.filter(r => r.alive && r.cue.id === c.id);
        if (m.cmd === 'stop' || (m.cmd === 'toggle' && runs.length)) runs.forEach(r => Engine.stop(r));
        else Engine.playOnly(c.id);
        break;
      }
    }
    setTimeout(send, 30);
  }

  function init() {
    const b = btn(); if (!b) return;
    let warned = 0;
    b.onclick = () => {
      if (on && blocked && now() - warned > 9000) { warned = now(); toast(BLOCKED + ' (Click again to turn the Stream Dock link off.)', 9000); return; }
      set(!on);
    };
    label();
    if (on) connect();
  }
  init();
  UI.onMode(() => setTimeout(send, 0));
  return { get on() { return on; }, get connected() { return connected; }, set };
})();
