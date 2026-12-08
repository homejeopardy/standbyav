/* Standby AV: MIDI, through Chrome's Web MIDI.
   MIDI cues send a note, controller or program change (for example to recall a scene on the
   sound desk). Incoming MIDI can press GO or panic, or start any cue that has a MIDI trigger.
   Nothing asks for MIDI access until a show uses it or the MIDI settings are opened.
   Also: MIDI Show Control (MSC) out and in, MIDI timecode (MTC) in, and playing MIDI files.
   MSC is "system exclusive" MIDI, which Chrome asks about separately. */
'use strict';

const Midi = (() => {
  let access = null, asking = null, learn = null, sysex = false;
  const rawHandlers = new Set();
  const KEY = 'sav-midi';
  const prefs = Object.assign({ out: '' }, JSON.parse(localStorage.getItem(KEY) || '{}'));
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  const inHandlers = new Set();

  /** want = { sysex: true } for MSC. Asking again for sysex replaces plain access. */
  async function enable(want = {}) {
    if (access && (sysex || !want.sysex)) return access;
    if (!navigator.requestMIDIAccess) return null;
    if (want.sysex && access && !asking?.sysex) asking = null;
    if (!asking) asking = navigator.requestMIDIAccess({ sysex: !!want.sysex }).then(a => {
      access = a; sysex = !!want.sysex || sysex;
      const hook = () => { for (const i of a.inputs.values()) i.onmidimessage = onMessage; emit(); };
      a.onstatechange = hook; hook();
      return a;
    }).catch(e => { console.warn('MIDI not allowed', e); asking = null; return access; });
    asking.sysex = !!want.sysex;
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
    rawHandlers.forEach(f => f(e.data, e.timeStamp));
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
    if (t.type === 'sq') return 'SQ5 scene ' + sqScene(t) + ch;
    return t.type;
  }

  /* Allen & Heath SQ scene recall (SQ MIDI Protocol V1.6, 3.1): bank change then program change,
     Bn 00 BK Cn PG. Scenes 1–128 = bank 0, 129–256 = bank 1, 257–300 = bank 2; PG = place in the bank from 0. */
  const sqScene = t => clamp(Math.round(+t.sqScene || 1), 1, 300);
  function sqBytes(t) {
    const ch = clamp((t.channel || 1) - 1, 0, 15), s = sqScene(t) - 1;
    return [0xB0 | ch, 0x00, Math.floor(s / 128), 0xC0 | ch, s % 128];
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
    else if (m.type === 'sq') o.send(sqBytes(m));
    return true;
  }

  /* ---------- MIDI Show Control ---------- */
  const MSC_CMDS = { 1: 'GO', 2: 'STOP', 3: 'RESUME', 4: 'TIMED GO', 5: 'LOAD', 6: 'SET', 7: 'FIRE', 8: 'ALL OFF', 9: 'RESTORE', 10: 'RESET', 11: 'GO OFF' };
  const MSC_FMTS = { 1: 'Lighting', 2: 'Moving lights', 16: 'Sound', 17: 'Music', 32: 'Machinery', 48: 'Video', 64: 'Projection', 96: 'Pyro', 127: 'All types' };
  const ascii = t => [...String(t || '')].map(ch => ch.charCodeAt(0) & 0x7F).filter(x => (x >= 0x30 && x <= 0x39) || x === 0x2E);
  /** The bytes of one MSC message. q and list are cue numbers like "12.5". */
  function msc({ dev = 127, fmt = 1, cmd = 1, q = '', list = '' }) {
    const b = [0xF0, 0x7F, clamp(+dev, 0, 127), 0x02, clamp(+fmt, 1, 127), clamp(+cmd, 1, 127)];
    if ([1, 2, 3, 5].includes(+cmd) && String(q).trim()) { b.push(...ascii(q)); if (String(list).trim()) b.push(0x00, ...ascii(list)); }
    if (+cmd === 7) b.push(clamp(+q || 0, 0, 127));
    b.push(0xF7);
    return b;
  }
  function parseMsc(d) {
    if (d[0] !== 0xF0 || d[1] !== 0x7F || d[3] !== 0x02 || d[d.length - 1] !== 0xF7) return null;
    const body = [...d.slice(6, -1)], z = body.indexOf(0);
    const txt = a => String.fromCharCode(...a);
    return { dev: d[2], fmt: d[4], cmd: d[5], q: txt(z >= 0 ? body.slice(0, z) : body), list: z >= 0 ? txt(body.slice(z + 1).filter(x => x)) : '' };
  }
  async function sendRaw(bytes, portName, at) {
    await enable(bytes[0] === 0xF0 ? { sysex: true } : {});
    const outs = outputs(), o = outs.find(x => x.name === (portName || prefs.out)) || outs[0];
    if (!o) return false;
    try { o.send(bytes, at); } catch (e) { console.warn('MIDI send', e); return false; }
    return true;
  }

  /* ---------- MIDI files ----------
     Reads a Standard MIDI File into [{ t: seconds, d: bytes }], all tracks merged, with tempo changes. */
  function parseFile(buf) {
    const v = new DataView(buf); let p = 0;
    const str = n => { let x = ''; for (let i = 0; i < n; i++) x += String.fromCharCode(v.getUint8(p + i)); p += n; return x; };
    const u32 = () => { const x = v.getUint32(p); p += 4; return x; }, u16 = () => { const x = v.getUint16(p); p += 2; return x; };
    const vlq = () => { let x = 0, b; do { b = v.getUint8(p++); x = (x << 7) | (b & 0x7F); } while (b & 0x80); return x; };
    if (str(4) !== 'MThd') throw new Error('not a MIDI file');
    const hl = u32(), start = p; u16(); const nt = u16(), div = u16(); p = start + hl;
    if (div & 0x8000) throw new Error('SMPTE-timed MIDI files aren’t supported');
    const evs = [], tempos = [[0, 500000]];
    for (let t = 0; t < nt && p < buf.byteLength; t++) {
      const id = str(4), len = u32(), end = p + len;
      if (id !== 'MTrk') { p = end; continue; }
      let tick = 0, run = 0;
      while (p < end) {
        tick += vlq();
        let st = v.getUint8(p);
        if (st < 0x80) st = run; else p++;
        if (st === 0xFF) { const ty = v.getUint8(p++), l = vlq(); if (ty === 0x51 && l === 3) tempos.push([tick, (v.getUint8(p) << 16) | (v.getUint8(p + 1) << 8) | v.getUint8(p + 2)]); p += l; continue; }
        if (st === 0xF0 || st === 0xF7) { const l = vlq(); p += l; continue; }
        run = st;
        const n = (st & 0xF0) === 0xC0 || (st & 0xF0) === 0xD0 ? 1 : 2;
        const d = [st]; for (let i = 0; i < n; i++) d.push(v.getUint8(p++));
        evs.push({ tick, d });
      }
      p = end;
    }
    tempos.sort((a, b) => a[0] - b[0]);
    const secOf = tick => {   // ticks to seconds through the tempo map
      let s = 0, lastT = 0, us = 500000;
      for (const [tt, u] of tempos) { if (tt >= tick) break; s += (tt - lastT) * us / div / 1e6; lastT = tt; us = u; }
      return s + (tick - lastT) * us / div / 1e6;
    };
    const out = evs.sort((a, b) => a.tick - b.tick).map(e => ({ t: secOf(e.tick), d: e.d }));
    return { events: out, duration: out.length ? out[out.length - 1].t : 0 };
  }
  /** All notes off and sustain off on every channel (after a MIDI file stops). */
  async function allOff(portName) {
    const outs = outputs(), o = outs.find(x => x.name === (portName || prefs.out)) || outs[0]; if (!o) return;
    for (let ch = 0; ch < 16; ch++) { try { o.send([0xB0 | ch, 123, 0]); o.send([0xB0 | ch, 64, 0]); } catch (e) { } }
  }
  function output(portName) { const outs = outputs(); return outs.find(x => x.name === (portName || prefs.out)) || outs[0] || null; }

  return {
    /** Feeds a message in as if it came from a device (for testing). */
    inject(d) { onMessage({ data: new Uint8Array(d), timeStamp: performance.now() }); },
    msc, parseMsc, sendRaw, sqBytes, parseFile, allOff, output, MSC_CMDS, MSC_FMTS, onRaw: f => rawHandlers.add(f), get sysex() { return sysex; },
    enable, outputs, inputs, send, matches, describe,
    get ready() { return !!access; }, get supported() { return !!navigator.requestMIDIAccess; },
    prefs, setOut(name) { prefs.out = name; localStorage.setItem(KEY, JSON.stringify(prefs)); emit(); },
    /** The next incoming message goes to f instead of the triggers. */
    learn(f) { enable(); learn = f; }, cancelLearn() { learn = null; }, get learning() { return !!learn; },
    onMessage: f => inHandlers.add(f), onChange: f => listeners.add(f)
  };
})();
