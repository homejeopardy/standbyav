/* Standby AV: MIDI, through Chrome's Web MIDI.
   MIDI cues send a note, controller or program change (for example to recall a scene on the
   sound desk). Incoming MIDI can press GO or panic, or start any cue that has a MIDI trigger.
   Nothing asks for MIDI access until a show uses it or the MIDI settings are opened. */
'use strict';

const Midi = (() => {
  let access = null, asking = null, learn = null;
  const KEY = 'sav-midi';
  const prefs = Object.assign({ out: '' }, JSON.parse(localStorage.getItem(KEY) || '{}'));
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  const inHandlers = new Set();

  async function enable() {
    if (access) return access;
    if (!navigator.requestMIDIAccess) return null;
    if (!asking) asking = navigator.requestMIDIAccess({ sysex: false }).then(a => {
      access = a;
      const hook = () => { for (const i of a.inputs.values()) i.onmidimessage = onMessage; emit(); };
      a.onstatechange = hook; hook();
      return a;
    }).catch(e => { console.warn('MIDI not allowed', e); asking = null; return null; });
    return asking;
  }
  const outputs = () => access ? [...access.outputs.values()] : [];
  const inputs = () => access ? [...access.inputs.values()] : [];

  /** A message as { type: 'note'|'noteoff'|'cc'|'pc', channel: 1–16 (0 = any, inputs only), a, b }. */
  function parse(d) {
    const st = d[0] & 0xF0, channel = (d[0] & 0x0F) + 1;
    if (st === 0x90 && d[2] > 0) return { type: 'note', channel, a: d[1], b: d[2] };
    if (st === 0x80 || (st === 0x90 && d[2] === 0)) return { type: 'noteoff', channel, a: d[1], b: d[2] || 0 };
    if (st === 0xB0) return { type: 'cc', channel, a: d[1], b: d[2] };
    if (st === 0xC0) return { type: 'pc', channel, a: d[1], b: 0 };
    return null;
  }
  function onMessage(e) {
    const m = parse(e.data); if (!m) return;
    if (learn) { const f = learn; learn = null; f(m); emit(); return; }
    inHandlers.forEach(f => f(m));
  }
  /** Does an incoming message match a trigger? (channel 0 = any channel) */
  function matches(t, m) {
    if (!t || !t.type) return false;
    if (t.type !== m.type) return false;
    if (t.channel && t.channel !== m.channel) return false;
    if (t.a != null && t.a !== '' && +t.a !== m.a) return false;
    return true;
  }
  function describe(t) {
    if (!t || !t.type) return 'none';
    const ch = t.channel ? ' ch ' + t.channel : ' any channel';
    if (t.type === 'note') return 'Note ' + t.a + ch;
    if (t.type === 'noteoff') return 'Note off ' + t.a + ch;
    if (t.type === 'cc') return 'Controller ' + t.a + ch;
    if (t.type === 'pc') return 'Program ' + t.a + ch;
    return t.type;
  }

  /** Sends one message. Returns false if there's no output. */
  async function send(m, portName) {
    await enable();
    const outs = outputs();
    const name = portName || prefs.out;
    const o = outs.find(x => x.name === name) || outs[0];
    if (!o) return false;
    const ch = clamp((m.channel || 1) - 1, 0, 15), a = clamp(+m.a || 0, 0, 127), b = clamp(+m.b || 0, 0, 127);
    if (m.type === 'note') o.send([0x90 | ch, a, b || 100]);
    else if (m.type === 'noteoff') o.send([0x80 | ch, a, 0]);
    else if (m.type === 'cc') o.send([0xB0 | ch, a, b]);
    else if (m.type === 'pc') o.send([0xC0 | ch, a]);
    return true;
  }

  return {
    enable, outputs, inputs, send, matches, describe,
    get ready() { return !!access; }, get supported() { return !!navigator.requestMIDIAccess; },
    prefs, setOut(name) { prefs.out = name; localStorage.setItem(KEY, JSON.stringify(prefs)); emit(); },
    /** The next incoming message goes to f instead of the triggers. */
    learn(f) { enable(); learn = f; }, cancelLearn() { learn = null; }, get learning() { return !!learn; },
    onMessage: f => inHandlers.add(f), onChange: f => listeners.add(f)
  };
})();
