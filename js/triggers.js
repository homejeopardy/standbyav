/* Standby AV: ways to start a cue other than GO (QLab calls them triggers).
   - Hotkey: a key on the keyboard starts the cue (in Run and Edit mode, when not typing).
   - MIDI: a note, controller or program change from a MIDI device starts it.
   - Time of day: it starts by itself at a set time (e.g. preshow music at 6:30 pm).
   Also the show's MIDI controls: GO, Pause all and Panic from a MIDI device.
   What happens if the cue is already playing is the cue's "If already playing" setting. */
'use strict';

const Triggers = (() => {
  const show = () => Engine.show;
  const all = () => show() ? [...Model.all(show())].map(([c]) => c) : [];
  /** Keys the app already uses, so they can't be hotkeys. */
  const RESERVED = new Set([' ', 'f', 'b', 'r', 'e', 'p', 'v', 't', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
  const keyName = k => k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k;

  /** Called by the page's key handler before its own keys. True if a cue took the key. */
  function key(e) {
    if (!show() || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return false;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const hits = all().filter(c => c.hotkey && c.hotkey === k);
    if (!hits.length) return false;
    e.preventDefault();
    hits.forEach(c => Engine.trigger(c.id));
    return true;
  }

  /* ---------- MIDI in ---------- */
  Midi.onMessage(m => {
    const s = show(); if (!s || $('#app').hidden) return;
    const ctl = s.settings.midiCtl || {};
    if (Midi.matches(ctl.go, m)) $('#go').click();
    if (Midi.matches(ctl.pause, m)) Engine.togglePause();
    if (Midi.matches(ctl.panic, m)) Engine.panic();
    for (const c of all()) if (c.midiIn && Midi.matches(c.midiIn, m)) Engine.trigger(c.id);
  });
  /* ---------- MIDI Show Control in ----------
     From a lighting desk: GO (with or without a cue number), STOP, RESUME, LOAD, ALL OFF, RESET. */
  Midi.onRaw(d => {
    const s = show(); if (!s || $('#app').hidden) return;
    const cfg = s.settings.mscIn; if (!cfg?.on) return;
    const m = Midi.parseMsc(d); if (!m) return;
    if (m.dev !== 127 && cfg.dev !== 127 && m.dev !== cfg.dev) return;
    const byNum = q => q && all().find(c => String(c.num) === q);
    const c = byNum(m.q);
    switch (m.cmd) {
      case 1: if (m.q) { if (c) Engine.trigger(c.id); } else $('#go').click(); break;   // GO
      case 2: if (c) Engine.runs.filter(r => r.alive && r.cue.id === c.id).forEach(r => Engine.stop(r)); else Engine.pauseAll(); break;   // STOP
      case 3: if (c) Engine.runs.filter(r => r.alive && r.cue.id === c.id).forEach(Engine.resumeRun); else Engine.resumeAll(); break;   // RESUME
      case 5: if (c) Engine.standby = c.id; break;   // LOAD
      case 8: Engine.panic(true); break;   // ALL OFF
      case 10: Engine.panic(true); if (s.cues[0]) Engine.standby = s.cues[0].id; break;   // RESET
    }
  });

  /** Ask for MIDI once a show uses it. */
  let asked = false;
  function usesMidi() {
    const s = show(); if (!s) return false;
    const ctl = s.settings.midiCtl || {};
    return !!(ctl.go || ctl.pause || ctl.panic) || !!s.settings.mscIn?.on || all().some(c => c.kind === 'midi' || c.kind === 'midifile' || c.midiIn);
  }
  const usesSysex = () => { const s = show(); return !!s && (!!s.settings.mscIn?.on || all().some(c => c.kind === 'midi' && c.midi.type === 'msc')); };

  /* ---------- time of day ---------- */
  const fired = new Set();
  function tick() {
    const s = show(); if (!s) return;
    if (!asked && usesMidi() && Midi.supported) { asked = true; Midi.enable({ sysex: usesSysex() }); }
    const d = new Date();
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const hms = hm + ':' + String(d.getSeconds()).padStart(2, '0');
    const day = d.toDateString();
    for (const c of all()) {
      if (!c.clockAt) continue;
      const at = c.clockAt.length === 5 ? c.clockAt + ':00' : c.clockAt;
      // fire within the 5 seconds after the time, once a day (a page asleep in the background can tick late)
      const due = at <= hms && at >= shift(d, -5);
      const tag = c.id + '|' + at + '|' + day;
      if (due && !fired.has(tag)) { fired.add(tag); Engine.trigger(c.id); toast('Started ' + (c.num ? c.num + ' ' : '') + Model.title(c, s) + ' (time of day ' + hm + ')', 4000); }
    }
  }
  function shift(d, sec) { const x = new Date(d.getTime() + sec * 1000); return [x.getHours(), x.getMinutes(), x.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); }
  setInterval(tick, 1000);

  return { key, RESERVED, keyName, usesMidi, rearm() { asked = false; } };
})();
