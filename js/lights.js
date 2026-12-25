/* Standby AV: cue lights on crew phones. Each crew position (fly rail, spot op, deck left…)
   opens lights.html on a phone and picks its position. When a cue that warns that position
   is standing by, the phone lights amber with the cue and its notes, and the crew member
   taps Ready. When the cue goes, the phone turns green with GO for three seconds.
   The stage manager can also send Standby / GO / Off by hand from the Cue lights window.
   Positions are part of the show; on/off and the room code belong to this computer.
   Uses the relay, in its own room, so crew phones can't press GO for the show. */
'use strict';

const Lights = (() => {
  const KEY = 'sav-lights';
  const prefs = Object.assign({ on: false, room: '' }, (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } })());
  const save = () => localStorage.setItem(KEY, JSON.stringify(prefs));
  const GO_MS = 3000;
  let link = null, connected = false, lastSig = '', lastSent = 0;
  const go = new Map();       // position id -> { until, cue }
  const manual = new Map();   // position id -> 'standby'
  const ack = new Map();      // position id -> standby key it acknowledged
  const seen = new Map();     // position id -> last time a phone there said hello
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());

  const show = () => Engine.show;
  const positions = () => show()?.settings.lights?.positions || [];
  const names = ids => ids.map(id => positions().find(p => p.id === id)?.name).filter(Boolean);
  const info = c => c ? { num: c.num || '', title: Model.title(c, show()), notes: c.notes || '' } : null;

  /** What every position's light is showing right now. */
  function state() {
    const s = show(); if (!s) return [];
    const sb = !Engine.standbyGone && Engine.standby && Model.find(s, Engine.standby), t = Date.now();
    return positions().map(p => {
      const g = go.get(p.id);
      if (g && g.until > t) return { id: p.id, name: p.name, state: 'go', cue: info(g.cue) };
      if (sb && (sb.lights || []).includes(p.id)) { const k = 'c' + sb.id; return { id: p.id, name: p.name, state: 'standby', cue: info(sb), key: k, ready: ack.get(p.id) === k }; }
      if (manual.get(p.id) === 'standby') return { id: p.id, name: p.name, state: 'standby', cue: null, key: 'm', ready: ack.get(p.id) === 'm' };
      return { id: p.id, name: p.name, state: 'off' };
    });
  }

  Engine.onFire(c => {
    const t = Date.now();
    for (const id of c.lights || []) { go.set(id, { until: t + GO_MS, cue: c }); manual.delete(id); ack.delete(id); }
    lastSig = ''; tick();
  });

  function tick() {
    if (!show()) return;
    const st = state(), t = Date.now();
    drawBar(st);
    if (!link || !connected) return;
    const sig = JSON.stringify(st);
    if (sig !== lastSig || t - lastSent > 2000) { lastSig = sig; lastSent = t; link.send('lights', { lights: st, show: show().name }); }
  }
  setInterval(tick, 200);

  /* By GO: which positions are warned for the cue standing by, and whether they're ready. */
  function drawBar(st) {
    let el = $('#lightsBar');
    if (!el) { el = document.createElement('div'); el.id = 'lightsBar'; $('.sb')?.appendChild(el); }
    const warned = st.filter(x => x.state !== 'off');
    el.hidden = !prefs.on || !warned.length;
    if (el.hidden) return;
    const h = warned.map(x => `<span class="lt ${x.state}${x.ready ? ' ready' : ''}">${esc(x.name)}${x.state === 'go' ? ' GO' : x.ready ? ' ✓' : ' …'}</span>`).join('');
    if (el.innerHTML !== h) el.innerHTML = h;
  }

  function onMessage(type, m) {
    if (m.pos) { if (!seen.has(m.pos)) emit(); seen.set(m.pos, Date.now()); }
    if (type === 'hello') { lastSig = ''; tick(); }
    if (type === 'ack' && m.pos && m.key) { ack.set(m.pos, m.key); lastSig = ''; tick(); emit(); }
  }

  function start() {
    stop();
    if (!prefs.room) { prefs.room = Relay.newRoom(); save(); }
    link = Relay.join('L' + prefs.room, onMessage, c => { connected = c; emit(); if (c) { lastSig = ''; tick(); } });
    emit();
  }
  function stop() { if (link) link.close(); link = null; connected = false; emit(); }
  if (prefs.on) setTimeout(start, 600);

  const url = () => new URL('lights.html?room=' + prefs.room, location.href).href;
  const present = id => Date.now() - (seen.get(id) || 0) < 15000;

  /* ---------- the Cue lights window ---------- */
  function openPanel() {
    let d = $('#lightsDlg');
    if (!d) {
      d = document.createElement('dialog'); d.id = 'lightsDlg';
      d.innerHTML = '<div class="dh"><h3>Cue lights</h3><span class="spacer"></span><button data-close>Done</button></div><div class="db" id="lightsBody"></div>';
      document.body.appendChild(d);
      d.querySelector('[data-close]').onclick = () => d.close();
    }
    const body = $('#lightsBody');
    const draw = () => {
      if (!d.open && body.innerHTML) return;
      const s = show(), lp = positions(), st = state();
      body.innerHTML = `<div class="insp">
        <div class="f"><span></span><div class="in"><label><input type="checkbox" id="ltOn" ${prefs.on ? 'checked' : ''}> Cue lights on (this computer)</label>${prefs.on ? `<span class="muted">${connected ? 'connected' : 'connecting to the relay…'}</span>` : ''}</div></div>
        ${prefs.on ? `<div class="f"><span>Crew phones open</span><div class="in remq"><div id="ltQr"></div><div><a href="${esc(url())}" target="_blank" rel="noopener">${esc(url())}</a><p class="muted">Each crew member scans this, then taps their position. Room code <b class="roomcode">${esc(prefs.room)}</b> <button id="ltNew">New code</button></p></div></div></div>` : ''}
        <div class="h">POSITIONS</div>
        ${lp.map((p, i) => { const x = st[i]; return `<div class="ltrow"><input data-ltname="${p.id}" value="${esc(p.name)}"><span class="ltphone ${present(p.id) ? 'ok' : ''}">${present(p.id) ? 'phone ✓' : 'no phone'}</span>
          <span class="ltstate ${x.state}${x.ready ? ' ready' : ''}">${x.state === 'go' ? 'GO' : x.state === 'standby' ? (x.ready ? 'Ready' : 'Standby') : 'Off'}</span>
          <button data-lt="standby" data-id="${p.id}">Standby</button><button data-lt="go" data-id="${p.id}">GO</button><button data-lt="off" data-id="${p.id}">Off</button><button data-ltdel="${p.id}" title="Remove this position">✕</button></div>`; }).join('') || '<p class="muted">No positions yet.</p>'}
        <div class="f"><span></span><div class="in"><button id="ltAdd">Add a position</button><span class="muted">Then tick positions on each cue (Basics tab → Cue light).</span></div></div>
        <p class="muted">A cue warns its positions while it stands by (amber), and turns them green when it goes. Standby / GO / Off here work by hand at any time.</p></div>`;
      if (prefs.on) UI.qr?.($('#ltQr'), url());
    };
    body.onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      const s = show(); s.settings.lights = s.settings.lights || { positions: [] };
      if (b.id === 'ltAdd') { UI.snapshot(); s.settings.lights.positions.push({ id: uid(), name: 'Position ' + (s.settings.lights.positions.length + 1) }); UI.changed(true); }
      else if (b.id === 'ltNew') { prefs.room = Relay.newRoom(); save(); start(); }
      else if (b.dataset.ltdel) { UI.snapshot(); s.settings.lights.positions = s.settings.lights.positions.filter(p => p.id !== b.dataset.ltdel); for (const [c] of Model.all(s)) if (c.lights) c.lights = c.lights.filter(x => x !== b.dataset.ltdel); UI.changed(true); }
      else if (b.dataset.lt) { const id = b.dataset.id; if (b.dataset.lt === 'go') { go.set(id, { until: Date.now() + GO_MS, cue: null }); manual.delete(id); ack.delete(id); } else if (b.dataset.lt === 'standby') { manual.set(id, 'standby'); ack.delete(id); } else { manual.delete(id); go.delete(id); } lastSig = ''; tick(); }
      draw();
    };
    body.onchange = e => { if (e.target.id === 'ltOn') { prefs.on = e.target.checked; save(); if (prefs.on) start(); else stop(); draw(); } };
    body.oninput = e => { const id = e.target.dataset.ltname; if (!id) return; const p = positions().find(x => x.id === id); if (p) { p.name = e.target.value; UI.changed(false); lastSig = ''; } };
    body.onfocusin = e => { if (e.target.dataset.ltname) UI.snapshot(); };
    draw();
    if (!d.open) d.showModal();
    clearInterval(d._t); d._t = setInterval(() => { if (!d.open) return clearInterval(d._t); if (!body.contains(document.activeElement) || document.activeElement.tagName !== 'INPUT') draw(); }, 1000);
    listeners.add(() => { if (d.open && document.activeElement?.tagName !== 'INPUT') draw(); });
  }

  return {
    get on() { return prefs.on; }, positions, names, openPanel, url,
    status() { return { connected, missing: positions().filter(p => !present(p.id)).map(p => p.name) }; },
    onChange: f => listeners.add(f)
  };
})();
