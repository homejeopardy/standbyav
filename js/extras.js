/* Standby AV: show-night tools.
   - Keep awake: holds the screen on while a show is open, so the computer doesn't dim or
     sleep in a long scene (Chrome's Wake Lock; works on Macs and Chromebooks).
   - Backup file: the show and every file it uses, in one .standbyav file (for a USB stick).
     "Import a show file…" on the home screen opens it again, files and all.
   - Pre-show check: one list of everything that could go wrong, green / amber / red.
   - Cue sheet: a printable list of the cues for the stage manager. It uses Courier, because
     the school printer drops jobs that use Menlo. */
'use strict';

const Extras = (() => {
  const show = () => Engine.show;
  const PREF = 'sav-awake';
  let awakeOn = localStorage.getItem(PREF) !== '0';
  let lock = null, asking = false, refused = '';

  /* ---------- keep awake ---------- */
  async function keepAwake() {
    const want = awakeOn && !!show() && !$('#app').hidden && document.visibilityState === 'visible';
    if (want && !lock && !asking && navigator.wakeLock) {
      asking = true;
      try { lock = await navigator.wakeLock.request('screen'); refused = ''; lock.addEventListener('release', () => { lock = null; }); } catch (e) { refused = e.message || String(e); }
      asking = false;
    }
    if (!want && lock) { try { await lock.release(); } catch (e) { } lock = null; }
  }
  setInterval(keepAwake, 2000);
  document.addEventListener('visibilitychange', keepAwake);

  /* ---------- backup file ----------
     Layout: "SAVBACKUP1\n", the length of the header in bytes and "\n", the header (JSON:
     the show and a list of its files), then each file's bytes, one after another. */
  const MAGIC = 'SAVBACKUP1\n';
  const mediaIds = s => {
    const ids = new Set();
    for (const [c] of Model.all(s)) for (const f of [c.sound?.file, c.visual?.file, c.midifile?.file]) if (f) ids.add(f);
    return [...ids];
  };
  async function saveBackup() {
    const s = show(); if (!s) return;
    await UI.saveNow?.();
    const media = [], blobs = [], missing = [];
    for (const id of mediaIds(s)) {
      const m = await Store.getMedia(id);
      if (!m) { missing.push(id); continue; }
      media.push({ id, name: m.name, type: m.blob.type, size: m.blob.size }); blobs.push(m.blob);
    }
    const head = new TextEncoder().encode(JSON.stringify({ format: 'standbyav-backup', version: 1, saved: Date.now(), show: s, media }));
    const file = new Blob([MAGIC, head.length + '\n', head, ...blobs], { type: 'application/octet-stream' });
    const name = (s.name || 'show').replace(/[\\/:*?"<>|]+/g, '-') + ' ' + new Date().toISOString().slice(0, 10) + '.standbyav';
    try {
      if (window.showSaveFilePicker) {   // Chrome: choose where (a USB stick, say)
        const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Standby AV backup', accept: { 'application/octet-stream': ['.standbyav'] } }] });
        const w = await h.createWritable(); await w.write(file); await w.close();
      } else {
        const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
      toast(`Saved the backup: ${media.length} file${media.length === 1 ? '' : 's'}, ${(file.size / 1e6).toFixed(1)} MB.` + (missing.length ? ` ${missing.length} file${missing.length === 1 ? ' is' : 's are'} missing from this browser and weren’t included.` : ''), 6000);
    } catch (e) { if (e.name !== 'AbortError') toast('Couldn’t save the backup: ' + e.message, 5000); }
  }
  /** Opens a backup file (from "Import a show file…"). Returns the show, or null if it isn't one. */
  async function openBackup(f) {
    const start = await f.slice(0, 40).text();
    if (!start.startsWith(MAGIC)) return null;
    const nl = start.indexOf('\n', MAGIC.length), len = parseInt(start.slice(MAGIC.length, nl), 10);
    const at = new TextEncoder().encode(start.slice(0, nl + 1)).length;
    const head = JSON.parse(await f.slice(at, at + len).text());
    let p = at + len;
    const need = p + head.media.reduce((n, m) => n + m.size, 0);
    if (head.format !== 'standbyav-backup' || !head.show || f.size < need) throw new Error('incomplete backup');
    for (const m of head.media) {
      const blob = f.slice(p, p + m.size, m.type); p += m.size;
      if (!(await Store.hasMedia(m.id))) await Store.putMediaBlob(m.id, m.name, blob.slice(0, blob.size, m.type));
    }
    const s = head.show; s.modified = Date.now();
    // Opening the backup of a show that's already here: keep both, the backup as a copy
    if (await Store.getShow(s.id)) { s.id = uid(); s.name = s.name + ' (backup ' + new Date(head.saved).toLocaleDateString() + ')'; }
    return s;
  }

  /* ---------- pre-show check ---------- */
  const usedSurfaces = s => new Set([...Model.all(s)].map(([c]) => c).filter(c => c.kind === 'video').map(c => Projection.surfaceOf(c.visual)?.output).filter(Boolean));
  async function checks() {
    const s = show(), out = [], all = [...Model.all(s)].map(([c]) => c);
    const add = (state, title, detail = '', fix = null) => out.push({ state, title, detail, fix });
    // files and targets
    const miss = all.filter(c => UI.isMissing(c));
    add(miss.length ? 'bad' : 'ok', miss.length ? `${miss.length} cue${miss.length > 1 ? 's are' : ' is'} missing a file` : 'Every file is here',
      miss.slice(0, 6).map(c => (c.num || '') + ' ' + Model.title(c, s)).join(', ') + (miss.length > 6 ? '…' : ''), miss.length ? { label: 'Show the first', fn: () => UI.reveal(miss[0].id) } : null);
    const broken = all.filter(c => UI.brokenWhy(c) && !UI.isMissing(c));
    add(broken.length ? 'bad' : 'ok', broken.length ? `${broken.length} cue${broken.length > 1 ? 's have' : ' has'} a problem` : 'Every cue has what it needs',
      broken.slice(0, 6).map(c => `${c.num || ''} ${Model.title(c, s)} (${UI.brokenWhy(c)})`).join(', '), broken.length ? { label: 'Show the first', fn: () => UI.reveal(broken[0].id) } : null);
    // sound
    const needMons = all.some(c => (c.sound || c.mic || c.visual)?.route === 'both' || (c.sound || c.mic || c.visual)?.route === 'mons');
    const needOuts = Math.max(0, ...all.map(c => { const m = (c.sound || c.mic)?.route === 'custom' ? (c.sound || c.mic).matrix || [] : []; let n = 0; m.forEach((r, i) => { if (r && (r[0] != null || r[1] != null)) n = i + 1; }); return n; }));
    if (!Sound.ready) add('warn', 'Sound hasn’t started yet', 'Chrome only starts sound after a click. Start it now so the first GO is instant.', { label: 'Start sound', fn: async () => { await Sound.ensure(); } });
    else {
      const ch = Sound.channels, dev = Sound.prefs.deviceLabel || 'The computer’s default output';
      if (needOuts > ch) add('bad', `Cues use output ${needOuts}, but ${dev.replace(/^The/, 'the')} has ${ch}`, 'Pick the desk in Sound, or change those cues’ output grids.', { label: 'Sound…', fn: () => $('#soundBtn').click() });
      else if (needMons && ch < 4) add('warn', `${dev} has ${ch} outputs: the monitors will be silent`, 'Fine for rehearsing on a laptop. For the show, pick the desk.', { label: 'Sound…', fn: () => $('#soundBtn').click() });
      else add('ok', `Sound: ${dev}, ${ch} outputs`, 'Use Sound → Output check to hear each one.');
    }
    // projectors
    const outs = s.settings.outputs.filter(o => usedSurfaces(s).has(o.id));
    for (const o of outs) {
      if (o.screen === 'wireless' && typeof Wireless !== 'undefined') { const [lv, ti, de] = Wireless.check(o); add(lv, ti, de, lv === 'ok' ? null : { label: 'Projection…', fn: () => { $('#checkDlg').close(); $('#projBtn').click(); } }); continue; }
      if (Projection.isOpen(o.id)) add('ok', `${o.name} is open`, Projection.status(o));
      else add('bad', `${o.name} isn’t open`, 'Cues show pictures on it.', { label: 'Open it', fn: () => Projection.open(o) });
    }
    // MIDI
    if (Triggers.usesMidi()) {
      const outsNeeded = all.some(c => c.kind === 'midi' || c.kind === 'midifile'), insNeeded = all.some(c => c.midiIn) || !!s.settings.midiCtl?.go || !!s.settings.mscIn?.on;
      if (!Midi.ready) add('bad', 'MIDI isn’t allowed yet', 'This show uses MIDI.', { label: 'Allow MIDI', fn: () => Midi.enable({ sysex: all.some(c => c.midi?.type === 'msc') || !!s.settings.mscIn?.on }) });
      else {
        if (outsNeeded) add(Midi.outputs().length ? 'ok' : 'bad', Midi.outputs().length ? 'MIDI out: ' + (Midi.prefs.out || Midi.outputs()[0].name) : 'No MIDI device to send to', Midi.outputs().length ? '' : 'Plug in the MIDI interface.');
        if (insNeeded) add(Midi.inputs().length ? 'ok' : 'bad', Midi.inputs().length ? 'MIDI in: ' + Midi.inputs().map(i => i.name).join(', ') : 'No MIDI device to listen to', Midi.inputs().length ? '' : 'Plug in the MIDI interface.');
      }
    }
    // timecode
    if (typeof TC !== 'undefined' && TC.listening) add(TC.running ? 'ok' : 'warn', TC.running ? 'Timecode coming in: ' + TC.text(TC.now) : 'No timecode coming in', TC.running ? '' : 'Normal until the timecode source starts playing.');
    // scripts
    if (all.some(c => c.kind === 'script') && !Engine.scriptsOn) add('bad', 'Script cues are off on this computer', 'They won’t run.', { label: 'Turn them on', fn: () => Engine.allowScripts(true) });
    // phone remote and cue lights
    if (Remote.on) add(Remote.connected ? (Remote.phones ? 'ok' : 'warn') : 'bad', Remote.connected ? (Remote.phones ? `Phone remote: ${Remote.phones} phone${Remote.phones > 1 ? 's' : ''} joined` : 'Phone remote on, no phone joined') : 'Phone remote can’t reach the relay', Remote.connected ? '' : 'Check the internet connection.');
    if (typeof Lights !== 'undefined' && Lights.on) {
      const st = Lights.status();
      add(!st.connected ? 'bad' : st.missing.length ? 'warn' : 'ok', !st.connected ? 'Cue lights can’t reach the relay' : st.missing.length ? 'Cue lights: no phone at ' + st.missing.join(', ') : 'Cue lights: every position has a phone', '');
    } else if (typeof Lights !== 'undefined' && Lights.positions().length && all.some(c => c.lights?.length)) add('warn', 'Cue lights are off on this computer', 'Cues warn crew positions, but no phone will light.', { label: 'Open Cue lights', fn: () => { $('#checkDlg').close(); Lights.openPanel(); } });
    // the rest
    add(awakeOn ? (lock ? 'ok' : 'warn') : 'warn', awakeOn ? (lock ? 'This computer will stay awake' : !navigator.wakeLock ? 'This browser can’t keep the screen awake' : refused ? 'The browser refused to keep the screen awake' : 'Asking to keep the screen awake…') : 'Keep awake is off', awakeOn ? (lock ? '' : 'Set the computer’s own screen sleep to Never for the show.' + (refused ? ' (' + refused + ')' : '')) : 'The screen may dim or sleep during the show.', awakeOn ? null : { label: 'Turn it on', fn: () => setAwake(true) });
    if (navigator.storage?.persisted) { const p = await navigator.storage.persisted(); add(p ? 'ok' : 'warn', p ? 'Chrome won’t clear this show’s files' : 'Chrome could clear stored files if the disk fills', p ? '' : 'Save a backup to be safe.'); }
    if (Engine.rehearsal) add('warn', 'Rehearsal is on', 'Auto-follows won’t happen.', { label: 'Turn it off', fn: () => $('#rehBtn').click() });
    if (Projection.blackout) add('warn', 'Blackout is on', '', { label: 'Turn it off', fn: () => $('#boBtn').click() });
    if (s.cues[0] && Engine.standby !== s.cues[0].id) add('warn', 'The standby isn’t on the first cue', 'Standing by: ' + (Model.find(s, Engine.standby) ? (Model.find(s, Engine.standby).num || '') + ' ' + Model.title(Model.find(s, Engine.standby), s) : 'end of the list'), { label: 'Go to the top', fn: () => { Engine.standby = s.cues[0].id; } });
    if (Engine.playing().length) add('warn', 'Something is still playing', Engine.playing().map(r => Model.title(r.cue, s)).join(', '));
    return out;
  }
  async function openCheck() {
    let d = $('#checkDlg');
    if (!d) {
      d = document.createElement('dialog'); d.id = 'checkDlg';
      d.innerHTML = '<div class="dh"><h3>Pre-show check</h3><span class="spacer"></span><button id="checkAgain">Check again</button><button data-close>Done</button></div><div class="db" id="checkBody"></div>';
      document.body.appendChild(d);
      d.querySelector('[data-close]').onclick = () => d.close();
      d.querySelector('#checkAgain').onclick = () => render();
    }
    let list = [];
    async function render() {
      list = await checks();
      const bad = list.filter(x => x.state === 'bad').length, warn = list.filter(x => x.state === 'warn').length;
      $('#checkBody').innerHTML = `<p class="checksum ${bad ? 'bad' : warn ? 'warn' : 'ok'}">${bad ? `${bad} problem${bad > 1 ? 's' : ''} to fix` : warn ? `Ready, with ${warn} thing${warn > 1 ? 's' : ''} to look at` : 'Ready for the show'}</p>` +
        list.map((x, i) => `<div class="check ${x.state}"><span class="ci">${x.state === 'ok' ? '✓' : x.state === 'warn' ? '!' : '✕'}</span><div><b>${esc(x.title)}</b>${x.detail ? `<small>${esc(x.detail)}</small>` : ''}</div>${x.fix ? `<button data-fix="${i}">${esc(x.fix.label)}</button>` : ''}</div>`).join('');
    }
    $('#checkBody').onclick = async e => { const b = e.target.closest('[data-fix]'); if (!b) return; await list[+b.dataset.fix].fix.fn(); setTimeout(render, 400); };
    await render();
    if (!d.open) d.showModal();
  }

  /* ---------- cue sheet ---------- */
  function what(c, s) {
    const cue = id => { const t = id && Model.find(s, id); return t ? (t.num ? t.num + ' ' : '') + Model.title(t, s) : '(none)'; };
    const db = v => v <= SILENCE_DB ? 'silent' : (v > 0 ? '+' : '') + Math.round(v) + ' dB';
    const route = r => ({ both: 'mains + monitors', mains: 'mains', mons: 'monitors only', custom: 'custom outputs' }[r] || r);
    let t = '';
    switch (c.kind) {
      case 'sound': { const o = c.sound; t = `Sound ${o.fileName || '(no file)'} at ${db(o.db)}, ${route(o.route)}`; if (o.fadeIn) t += `, fades in ${short(o.fadeIn)}`; if (o.plays === 0) t += ', loops'; else if (o.plays > 1) t += `, plays ${o.plays}×`; if (Model.hasLoop(o)) t += ', vamp'; break; }
      case 'video': { const v = c.visual, box = Projection.surfaceOf(v); const what = v.content === 'media' ? (v.fileName || '(no file)') : v.content === 'text' ? '“' + (v.text || '').split('\n')[0] + '”' : v.content === 'colour' ? (v.colour === '#000000' ? 'black' : 'colour ' + v.colour) : v.content; t = `Shows ${what}${box ? ' on ' + Model.surfaceLabel(s, box) : ''}`; if (v.fadeIn) t += `, fades in ${short(v.fadeIn)}`; if (v.clearAfter) t += `, clears after ${short(v.clearAfter)}`; break; }
      case 'fade': { const f = c.fade; t = `Fades ${cue(f.target)} ${f.stop ? 'out and stops it' : [f.changeSound ? 'to ' + db(f.db) : '', f.changePicture ? 'picture to ' + Math.round(f.opacity * 100) + '%' : ''].filter(Boolean).join(', ')} over ${short(f.duration)}`; break; }
      case 'group': t = `${{ all: 'Plays together', playlist: 'Plays in order', random: 'Plays one at random' }[c.mode || 'all']}: ${c.children.length} cue${c.children.length === 1 ? '' : 's'}`; break;
      case 'wait': t = `Waits ${short(c.wait.duration)}`; break;
      case 'mic': t = `Mic ${c.mic.deviceName || '(default input)'} at ${db(c.mic.db)}, ${route(c.mic.route)}`; break;
      case 'midi': t = Model.title(c, s); break;
      case 'midifile': t = `Plays MIDI file ${c.midifile.fileName || '(none)'}`; break;
      case 'script': t = 'Runs a script'; break;
      case 'memo': t = 'Memo'; break;
      default: if (Model.control.includes(c.kind)) t = Model.title(c, s);
    }
    const trig = [c.hotkey ? 'key ' + Triggers.keyName(c.hotkey) : '', c.midiIn ? 'MIDI ' + Midi.describe(c.midiIn) : '', c.clockAt ? 'at ' + c.clockAt : '', c.tcAt ? 'timecode ' + c.tcAt : ''].filter(Boolean);
    if (c.armed === false) t += ' [DISARMED]';
    if (trig.length) t += ' (also starts by ' + trig.join(', ') + ')';
    if (c.lights?.length && typeof Lights !== 'undefined') t += ' · cue light: ' + Lights.names(c.lights).join(', ');
    return t;
  }
  function cueSheet() {
    const s = show(); if (!s) return;
    const then = c => c.after === 'auto' ? 'next after ' + short(c.autoTime || 0) : c.after === 'follow' ? 'next when done' : '';
    const rows = (list, depth = 0, top = true) => list.map(c => `<tr class="${c.kind === 'group' ? 'grp' : ''}${c.flag ? ' flag' : ''}"><td class="n">${esc(c.num || '')}</td><td style="padding-left:${6 + depth * 16}px">${depth ? '↳ ' : ''}${esc(Model.title(c, s))}</td><td>${esc(what(c, s))}</td><td class="t">${c.delay > 0 ? short(c.delay) : ''}</td><td class="t">${top ? then(c) : ''}</td><td>${esc(c.notes || '')}</td></tr>` + (c.children ? rows(c.children, depth + 1, false) : '')).join('');
    const body = s.lists.map(l => `${s.lists.length > 1 ? `<h2>${esc(l.name)}</h2>` : ''}<table><thead><tr><th>Cue</th><th>Name</th><th>What it does</th><th>Pre-wait</th><th>Then</th><th>Notes</th></tr></thead><tbody>${rows(l.cues)}</tbody></table>`).join('');
    const w = window.open('', '_blank');
    if (!w) return toast('Chrome blocked the cue sheet. Allow pop-ups for this site.', 5000);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(s.name)}: cue sheet</title><style>
      body{font-family:"Courier New",Courier,Monaco,monospace;font-size:10.5pt;color:#000;margin:18px}
      h1{font-size:15pt;margin:0}h2{font-size:12pt;margin:18px 0 6px}.sub{color:#444;margin:2px 0 12px}
      table{border-collapse:collapse;width:100%}th,td{border:1px solid #888;padding:4px 6px;vertical-align:top;text-align:left}
      th{background:#eee}td.n{font-weight:bold;white-space:nowrap}td.t{white-space:nowrap}tr.grp td{background:#f4f4f4;font-weight:bold}tr.flag td.n::after{content:" ⚑"}
      thead{display:table-header-group}tr{page-break-inside:avoid}.bar{margin-bottom:12px}
      @media print{.bar{display:none}body{margin:0}}
    </style></head><body><div class="bar"><button onclick="print()">Print</button></div><h1>${esc(s.name)}</h1><p class="sub">Cue sheet · ${new Date().toLocaleDateString()} · ${[...Model.all(s)].length} cues</p>${body}</body></html>`);
    w.document.close();
  }

  function setAwake(v) { awakeOn = !!v; localStorage.setItem(PREF, v ? '1' : '0'); keepAwake(); }

  return { saveBackup, openBackup, openCheck, cueSheet, setAwake, get awake() { return awakeOn; }, get awakeHeld() { return !!lock; }, get awakeRefused() { return refused; } };
})();
