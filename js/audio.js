/* Standby AV: sound output.
   Every sound goes through one Web Audio graph:
     file -> cue level/fades -> mains bus (outputs 1-2) and/or monitors bus (outputs 3-4) -> chosen device
   With the SQ5+ on USB, Chrome sees a many-channel device, so mains land on USB 1-2 and
   monitors on USB 3-4. On a device with only two outputs (a laptop's speakers) the monitors
   bus has nowhere to go and is left silent; the status bar says so. */
'use strict';

const Sound = (() => {
  let ctx = null, merger, mains, mons, metM, metN, channels = 2;
  const prefs = loadPrefs();
  const listeners = new Set();

  function loadPrefs() {
    try { return Object.assign({ deviceId: '', deviceLabel: '', mainsDB: 0, monsDB: 0 }, JSON.parse(localStorage.getItem('sav-audio') || '{}')); }
    catch (e) { return { deviceId: '', deviceLabel: '', mainsDB: 0, monsDB: 0 }; }
  }
  function savePrefs() { try { localStorage.setItem('sav-audio', JSON.stringify(prefs)); } catch (e) { } }
  const emit = () => listeners.forEach(f => f());

  function bus() {
    const g = ctx.createGain();
    g.channelCount = 2; g.channelCountMode = 'explicit'; g.channelInterpretation = 'speakers';
    return g;
  }

  function build() {
    const max = ctx.destination.maxChannelCount || 2;
    channels = max >= 4 ? 4 : Math.max(1, Math.min(2, max));
    mains = bus(); mons = bus();
    if (channels < 2) {
      // A mono output: let the browser mix the mains down; monitors have nowhere to go.
      mains.connect(ctx.destination);
    } else {
      ctx.destination.channelCount = channels;
      ctx.destination.channelCountMode = 'explicit';
      ctx.destination.channelInterpretation = 'discrete';
      merger = ctx.createChannelMerger(channels);
      merger.connect(ctx.destination);
      const sm = ctx.createChannelSplitter(2);
      mains.connect(sm); sm.connect(merger, 0, 0); sm.connect(merger, 1, 1);
    }
    if (channels === 4) {
      const sn = ctx.createChannelSplitter(2);
      mons.connect(sn); sn.connect(merger, 0, 2); sn.connect(merger, 1, 3);
    }
    metM = ctx.createAnalyser(); metM.fftSize = 512; mains.connect(metM);
    metN = ctx.createAnalyser(); metN.fftSize = 512; mons.connect(metN);
    mains.gain.value = dbToGain(prefs.mainsDB);
    mons.gain.value = dbToGain(prefs.monsDB);
  }

  async function ensure() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      if (prefs.deviceId && ctx.setSinkId) {
        try { await ctx.setSinkId(prefs.deviceId); } catch (e) { console.warn('output device not found', e); }
      }
      build();
      emit();
    }
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { } }
    return ctx;
  }

  /** Makes the nodes for one sound, ready to start instantly. */
  function prepare(url) {
    if (!ctx) return null;
    const el = new Audio();
    el.preload = 'auto';
    el.src = url;
    const src = ctx.createMediaElementSource(el);
    const up = bus();               // mono files come out of both sides
    const pan = ctx.createStereoPanner();
    const g = ctx.createGain(); g.gain.value = 0;
    const dk = ctx.createGain();    // ducking, kept apart from the cue's own level and fades
    src.connect(up); up.connect(pan); pan.connect(g); g.connect(dk);
    return { el, src, up, pan, g, dk, url, routed: false, stopped: false, shape: 'even' };
  }

  /** Live input (a Mic cue): the same chain as a file, fed from a microphone or line input. */
  async function prepareMic(deviceId) {
    if (!ctx) return null;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const src = ctx.createMediaStreamSource(stream);
    const up = bus(), pan = ctx.createStereoPanner(), g = ctx.createGain(), dk = ctx.createGain();
    g.gain.value = 0;
    src.connect(up); up.connect(pan); pan.connect(g); g.connect(dk);
    return { el: null, stream, src, up, pan, g, dk, routed: false, stopped: false, shape: 'even', live: true };
  }
  async function inputs() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'); } catch (e) { return []; }
  }

  /** Starts a sound. opts: { db, fadeIn, route: 'both'|'mains'|'mons', start, loop, pan, rate, pitch, shape } */
  function play(h, opts) {
    if (!h) return null;
    const route = opts.route || 'both';
    if (!h.routed) {
      if (route !== 'mons') h.dk.connect(mains);
      if (route !== 'mains') h.dk.connect(mons);
      h.routed = true;
    }
    h.shape = opts.shape || 'even';
    setPan(h, opts.pan || 0);
    if (h.el) {
      h.el.loop = !!opts.loop;
      setRate(h, opts.rate || 1, opts.pitch);
      try { h.el.currentTime = opts.start || 0; } catch (e) { }
    }
    const target = dbToGain(opts.db ?? 0);
    const t = ctx.currentTime;
    h.g.gain.cancelScheduledValues(t);
    if (opts.fadeIn > 0) { h.g.gain.setValueAtTime(0, t); curve(h.g.gain, 0, target, opts.fadeIn, h.shape); }
    else h.g.gain.setValueAtTime(target, t);
    h.level = opts.db ?? 0;
    const p = h.el?.play();
    if (p) p.catch(e => console.warn('play failed', e));
    return h;
  }

  /** A fade. 'even' steps in decibels (sounds steady); 'smooth' is an S-curve that eases in and
      out; 'linear' is a straight line in raw level (quick to drop at first, long tail). */
  function curve(param, from, to, sec, shape = 'even') {
    const t = ctx.currentTime + 0.01;
    const n = Math.max(2, Math.ceil(sec * 40));
    const a = from > 0 ? 20 * Math.log10(from) : SILENCE_DB, b = to > 0 ? 20 * Math.log10(to) : SILENCE_DB;
    const pts = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const k = i / (n - 1);
      if (shape === 'linear') pts[i] = from + (to - from) * k;
      else if (shape === 'smooth') { const e = (1 - Math.cos(Math.PI * k)) / 2; pts[i] = from + (to - from) * e; }
      else pts[i] = (i === n - 1) ? to : dbToGain(a + (b - a) * k);
    }
    if (to === 0) pts[n - 1] = 0;
    if (from === 0) pts[0] = 0;
    param.setValueAtTime(from, t - 0.005);
    param.setValueCurveAtTime(pts, t, sec);
  }

  function fadeTo(h, db, sec, shape) {
    if (!h || h.stopped || !ctx) return;
    const p = h.g.gain, t = ctx.currentTime;
    const cur = p.value;
    p.cancelScheduledValues(t);
    p.setValueAtTime(cur, t);
    const target = dbToGain(db);
    if (sec > 0) curve(p, cur, target, sec, shape || h.shape); else p.setValueAtTime(target, t);
    h.level = db;
  }

  /** Left/right: -1 left, 0 centre, 1 right. */
  function setPan(h, v) { if (h && h.pan && ctx) h.pan.pan.setTargetAtTime(clamp(v, -1, 1), ctx.currentTime, 0.02); }
  /** Speed. pitch = true changes the pitch with the speed (like a tape); false keeps it. */
  function setRate(h, r, pitch = true) {
    if (!h || !h.el) return;
    h.el.preservesPitch = !pitch;
    h.el.playbackRate = clamp(r || 1, 0.25, 4);
  }
  /** Lowers a sound under another one (db below 0), or brings it back (0). */
  function duck(h, db, sec) {
    if (!h || h.stopped || !ctx || !h.dk) return;
    const p = h.dk.gain, t = ctx.currentTime, cur = p.value;
    p.cancelScheduledValues(t); p.setValueAtTime(cur, t);
    const target = dbToGain(db);
    if (sec > 0) curve(p, cur, target, sec, 'smooth'); else p.setValueAtTime(target, t);
  }

  function stop(h) {
    if (!h || h.stopped) return;
    h.stopped = true;
    if (h.stream) { h.stream.getTracks().forEach(t => t.stop()); try { h.dk.disconnect(); h.g.disconnect(); h.pan.disconnect(); h.up.disconnect(); h.src.disconnect(); } catch (e) { } return; }
    try { h.el.pause(); } catch (e) { }
    try { h.dk?.disconnect(); h.g.disconnect(); h.pan?.disconnect(); h.up.disconnect(); h.src.disconnect(); } catch (e) { }
    h.el.removeAttribute('src');
    try { h.el.load(); } catch (e) { }
  }

  function peak(an) {
    if (!an) return SILENCE_DB;
    const a = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(a);
    let m = 0;
    for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; }
    return m > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(m)) : SILENCE_DB;
  }

  async function devices() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      return list.filter(d => d.kind === 'audiooutput');
    } catch (e) { return []; }
  }

  return {
    ensure, prepare, prepareMic, inputs, play, fadeTo, stop, devices, setPan, setRate, duck,
    get ready() { return !!ctx && ctx.state === 'running'; },
    get channels() { return channels; },
    get prefs() { return prefs; },
    get time() { return ctx ? ctx.currentTime : 0; },
    meters: () => ({ mains: peak(metM), mons: peak(metN) }),
    onChange: f => listeners.add(f),
    setMaster(which, db) {
      prefs[which === 'mons' ? 'monsDB' : 'mainsDB'] = db; savePrefs();
      const g = which === 'mons' ? mons : mains;
      if (g) g.gain.setTargetAtTime(dbToGain(db), ctx.currentTime, 0.02);
    },
    /** A one-second test tone at -20 dB on the mains or the monitors. */
    async tone(which, freq = 440) {
      await ensure();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = freq; g.gain.value = 0.1;
      o.connect(g); g.connect(which === 'mons' ? mons : mains);
      o.start(); o.stop(ctx.currentTime + 1);
      o.onended = () => { o.disconnect(); g.disconnect(); };
    },
    /** Device names are hidden by Chrome until the page has asked for the microphone once. */
    async unlockNames() {
      try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); return true; }
      catch (e) { return false; }
    },
    /** Switches output device. Only call while nothing is playing: the graph is rebuilt. */
    async setDevice(id, label) {
      prefs.deviceId = id; prefs.deviceLabel = label || ''; savePrefs();
      if (ctx) { try { await ctx.close(); } catch (e) { } ctx = null; }
      await ensure();
    }
  };
})();
