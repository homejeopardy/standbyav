/* Standby AV: timecode in. Cues can start at a timecode (QLab's timecode trigger), so the
   show follows a backing track, a video playback machine or a lighting desk.
   Two sources:
   - MTC: MIDI timecode, from a MIDI device (quarter-frame messages, and full-frame jumps).
   - LTC: the audio timecode signal (the "screech"), into a sound input. Decoded here.
   A cue fires when the timecode passes its time while running forward. A jump of more than
   2 seconds doesn't fire the cues it skipped, and going back lets them fire again. */
'use strict';

const TC = (() => {
  let cur = null;           // { h, m, s, f, fps } of the last frame read
  let lastAt = 0;           // when that frame arrived (performance.now)
  let lastFrames = null;    // frames since midnight at the last check
  let ltc = null;           // { ctx, stream, node }
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  const show = () => Engine.show;
  const cfg = () => show()?.settings.timecode || { source: 'off', input: '', fps: 30 };

  const fpsOf = () => cur?.fps || cfg().fps || 30;
  const toFrames = (t, fps) => ((t.h * 60 + t.m) * 60 + t.s) * fps + t.f;
  /** "01:02:03:04" (or "1:02:03" with no frames) to { h, m, s, f }, or null. */
  function parse(txt) {
    const p = String(txt || '').trim().split(/[:;.]/).map(x => parseInt(x, 10));
    if (p.length < 3 || p.some(x => !isFinite(x))) return null;
    return { h: p[0], m: p[1], s: p[2], f: p[3] || 0 };
  }
  const two = n => String(n).padStart(2, '0');
  const text = t => t ? `${two(t.h)}:${two(t.m)}:${two(t.s)}:${two(t.f)}` : '--:--:--:--';

  /** A new frame from either source. */
  function frame(t) {
    cur = t; lastAt = performance.now();
    const fps = fpsOf(), now = toFrames(t, fps);
    if (lastFrames != null && show()) {
      const d = now - lastFrames;
      if (d > 0 && d <= fps * 2) {
        for (const [c] of Model.all(show())) {
          if (!c.tcAt) continue;
          const at = parse(c.tcAt); if (!at) continue;
          const af = toFrames(at, fps);
          if (af > lastFrames && af <= now) { Engine.trigger(c.id); toast(`Started ${c.num || ''} ${Model.title(c, show())} (timecode ${text(at)})`, 3000); }
        }
      }
    }
    lastFrames = now;
    emit();
  }

  /* ---------- MTC ---------- */
  const qf = new Array(8).fill(0);
  let qfSeen = 0;
  const MTC_FPS = [24, 25, 29.97, 30];
  Midi.onRaw(d => {
    if (cfg().source !== 'mtc') return;
    if (d[0] === 0xF1) {
      const piece = d[1] >> 4, val = d[1] & 0x0F;
      qf[piece] = val; qfSeen |= 1 << piece;
      if (piece === 7 && qfSeen === 0xFF) {
        const rate = MTC_FPS[(qf[7] >> 1) & 3], fps = Math.round(rate);
        let t = { f: qf[0] | (qf[1] << 4), s: qf[2] | (qf[3] << 4), m: qf[4] | (qf[5] << 4), h: qf[6] | ((qf[7] & 1) << 4), fps };
        // a full set of quarter frames takes two frames to arrive, so it's two frames old
        t = addFrames(t, 2);
        frame(t);
      }
      if (piece === 7) qfSeen = 0;
    } else if (d[0] === 0xF0 && d[1] === 0x7F && d[3] === 0x01 && d[4] === 0x01) {   // full frame (a jump)
      const fps = Math.round(MTC_FPS[(d[5] >> 5) & 3]);
      lastFrames = null;   // a jump never fires what it skips
      frame({ h: d[5] & 0x1F, m: d[6], s: d[7], f: d[8], fps });
    }
  });
  function addFrames(t, n) {
    const fps = t.fps, tot = toFrames(t, fps) + n;
    return { h: Math.floor(tot / (fps * 3600)) % 24, m: Math.floor(tot / (fps * 60)) % 60, s: Math.floor(tot / fps) % 60, f: tot % fps, fps };
  }

  /* ---------- LTC ----------
     Biphase-mark: every bit starts with a flip of the signal, and a 1 has a second flip half
     way through. So a long gap between flips is a 0, two short gaps are a 1. 80 bits make a
     frame, ending in a fixed sync pattern. Runs in an AudioWorklet so it never misses samples. */
  const WORKLET = `
  class LTC extends AudioWorkletProcessor {
    constructor() { super(); this.prev = 0; this.n = 0; this.bit = sampleRate / 2000; this.half = false; this.bits = []; this.maxF = 0; this.lvl = 0; }
    push(b) {
      const B = this.bits; B.push(b); if (B.length > 80) B.shift();
      if (B.length < 80) return;
      const sync = [0,0,1,1,1,1,1,1,1,1,1,1,1,1,0,1];
      for (let i = 0; i < 16; i++) if (B[64 + i] !== sync[i]) return;
      const v = (a, n) => { let x = 0; for (let i = 0; i < n; i++) x |= B[a + i] << i; return x; };
      const f = v(0, 4) + 10 * v(8, 2), s = v(16, 4) + 10 * v(24, 3), m = v(32, 4) + 10 * v(40, 3), h = v(48, 4) + 10 * v(56, 2);
      if (f > this.maxF) this.maxF = f;
      this.port.postMessage({ h, m, s, f, maxF: this.maxF, lvl: this.lvl });
      this.bits = [];
    }
    process(inputs) {
      const x = inputs[0] && inputs[0][0]; if (!x) return true;
      for (let i = 0; i < x.length; i++) {
        const a = Math.abs(x[i]); this.lvl = Math.max(a, this.lvl * 0.9995);
        const th = Math.max(0.01, this.lvl * 0.3);
        const sgn = x[i] > th ? 1 : x[i] < -th ? -1 : this.prev;
        this.n++;
        if (sgn !== this.prev && this.prev !== 0) {
          const gap = this.n; this.n = 0;
          if (gap > this.bit * 0.75) { if (gap < this.bit * 1.5) { this.push(0); this.bit = this.bit * 0.95 + gap * 0.05; } this.half = false; }
          else if (gap > this.bit * 0.25) { if (this.half) { this.push(1); this.half = false; this.bit = this.bit * 0.95 + gap * 2 * 0.05; } else this.half = true; }
        }
        this.prev = sgn;
      }
      return true;
    }
  }
  registerProcessor('sav-ltc', LTC);`;

  async function startLtc() {
    stopLtc();
    try {
      const ctx = new AudioContext();
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
      const dev = cfg().input;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: dev ? { exact: dev } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const src = ctx.createMediaStreamSource(stream), node = new AudioWorkletNode(ctx, 'sav-ltc');
      src.connect(node);   // not connected to the speakers
      node.port.onmessage = e => { const t = e.data; const fps = t.maxF >= 29 ? 30 : t.maxF >= 24 ? 25 : t.maxF >= 23 ? 24 : (cfg().fps || 30); frame({ h: t.h, m: t.m, s: t.s, f: t.f, fps }); };
      ltc = { ctx, stream, node };
      emit();
      return true;
    } catch (e) { console.warn('LTC', e); toast('Couldn’t listen for timecode: ' + (e.message || e), 5000); return false; }
  }
  function stopLtc() {
    if (!ltc) return;
    ltc.stream.getTracks().forEach(t => t.stop()); try { ltc.ctx.close(); } catch (e) { }
    ltc = null; emit();
  }

  /** Call when the show's timecode settings change or a show opens. */
  function apply() {
    const c = cfg();
    lastFrames = null; cur = null;
    if (c.source === 'ltc') startLtc(); else stopLtc();
    if (c.source === 'mtc') Midi.enable({ sysex: true });
    emit();
  }

  return {
    apply, parse, text, _worklet: WORKLET, _frame: frame,
    get now() { return cur; },
    /** Running = a frame arrived in the last half second. */
    get running() { return !!cur && performance.now() - lastAt < 500; },
    get listening() { return cfg().source !== 'off'; },
    onChange: f => listeners.add(f)
  };
})();
