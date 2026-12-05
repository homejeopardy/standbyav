/* Standby AV: the show model and the cue engine.
   The engine keeps the cue standing by, fires cues on GO, runs delays, follows and fades,
   and tracks what's playing. Sound goes through Sound (audio.js); pictures are handed to
   Projection (projection.js), which draws them on every projector window. */
'use strict';

const Model = {
  kinds: {
    sound: { label: 'Sound', icon: '♪' },
    video: { label: 'Video', icon: '▶' },
    group: { label: 'Group', icon: '▣' },
    fade: { label: 'Fade', icon: '↘' },
    wait: { label: 'Wait', icon: '⧗' },
    memo: { label: 'Memo', icon: '✎' },
    mic: { label: 'Mic', icon: '◎' },
    midi: { label: 'MIDI', icon: '⌁' },
    start: { label: 'Start', icon: '▷' },
    stop: { label: 'Stop', icon: '◻' },
    pause: { label: 'Pause', icon: '❙❙' },
    devamp: { label: 'Devamp', icon: '↷' },
    goto: { label: 'Go to', icon: '➔' },
    arm: { label: 'Arm', icon: '◉' }
  },
  colors: { sound: '#6F9BC4', video: '#C2569C', group: '#7FA889', fade: '#5BB0B5', wait: '#8E8C86', memo: '#8E8C86',
    mic: '#5F86C9', midi: '#D9A441', start: '#9B86C9', stop: '#9B86C9', pause: '#9B86C9', devamp: '#9B86C9', goto: '#9B86C9', arm: '#9B86C9' },
  /** Cues that act on another cue (QLab calls them transport cues). */
  control: ['start', 'stop', 'pause', 'devamp', 'goto', 'arm'],

  newShow(name) {
    return { id: uid(), name: name || 'Untitled show', modified: Date.now(), version: 1, cues: [],
      settings: { outputs: [], surfaces: [], fadeAllTime: 3, panicTime: 0.5 } };
  },
  /** A projector: one output window, on a screen or as a test window. */
  newOutput(n) { return { id: uid(), name: 'Projector ' + n, screen: 'window' }; },
  /** A box: one area of a projector's picture with its own corner pin. The first box on a
      projector fills it; later ones start as a smaller box so they're easy to see and drag. */
  newSurface(n, outputId, first = true) {
    const k = first ? 0 : 0.25 + ((n % 3) - 1) * 0.08;
    const corners = first ? [[0, 0], [1, 0], [1, 1], [0, 1]] : [[k, k], [k + 0.35, k], [k + 0.35, k + 0.35], [k, k + 0.35]];
    return { id: uid(), name: 'Box ' + n, output: outputId, corners, masks: [], brightness: 1 };
  },
  /** "Projector 1 · Box 2", or just the box name when there's one projector with one box. */
  surfaceLabel(show, sf) {
    const o = show.settings.outputs.find(x => x.id === sf.output);
    return o ? o.name + ' · ' + sf.name : sf.name;
  },
  newCue(kind, num) {
    const c = { id: uid(), kind, num: num || '', name: '', delay: 0, after: 'go', autoTime: 0, notes: '', color: null, flag: false,
      armed: true, hotkey: '', midiIn: null, clockAt: '', second: 'nothing' };
    if (kind === 'sound') c.sound = { file: null, fileName: '', duration: null, db: 0, fadeIn: 0, fadeOut: 0, start: 0, end: null, plays: 1, route: 'both',
      pan: 0, rate: 1, pitch: true, duck: 0, duckTime: 1, shape: 'even', endFade: 0 };
    if (kind === 'video') c.visual = Model.newVisual('media');
    if (kind === 'group') { c.children = []; c.mode = 'all'; c.shuffle = false; c.loopList = false; }
    if (kind === 'fade') c.fade = { target: null, changeSound: true, db: SILENCE_DB, changePicture: false, opacity: 0, duration: 3, stop: true,
      shape: 'even', changeView: false, zoom: 1, x: 0, y: 0 };
    if (Model.control.includes(kind)) c.ctl = { target: null, fade: null, arm: true };
    if (kind === 'midi') c.midi = { port: '', type: 'pc', channel: 1, a: 0, b: 100 };
    if (kind === 'mic') c.mic = { device: '', deviceName: '', db: 0, route: 'both', pan: 0, fadeIn: 0, fadeOut: 1 };
    if (kind === 'wait') c.wait = { duration: 5 };
    return c;
  },
  newVisual(content) {
    return { content, surface: null, file: null, fileName: '', duration: null, isMovie: false, fit: 'fit',
      start: 0, end: null, plays: 1, atEnd: 'clear', playSound: true, db: 0, route: 'mains',
      text: content === 'text' ? 'Title' : '', textSize: 0.1, textColor: '#FFFFFF', align: 'center', bg: null,
      colour: '#000000', spot: { x: 0.5, y: 0.5, size: 0.25, soft: 0.5, toX: null, toY: null, toSize: null, moveTime: 0 },
      opacity: 1, fadeIn: content === 'media' ? 0 : 1, fadeOut: 1, clearAfter: 0,
      zoom: 1, x: 0, y: 0, drift: { time: 0, zoom: null, x: null, y: null }, replace: false,
      rotate: 0, flipH: false, flipV: false, bright: 1, contrast: 1, sat: 1, tint: null, tintAmt: 0.4, rate: 1, endFade: 0 };
  },
  /** Every cue, depth first, with its parent. */
  *walk(list, parent = null) {
    for (const c of list) { yield [c, parent]; if (c.children) yield* Model.walk(c.children, c); }
  },
  find(show, id) { for (const [c] of Model.walk(show.cues)) if (c.id === id) return c; return null; },
  parentOf(show, id) { for (const [c, p] of Model.walk(show.cues)) if (c.id === id) return p; return null; },
  listOf(show, id) { const p = Model.parentOf(show, id); return p ? p.children : show.cues; },
  /** What the cue list shows as its name. */
  title(c, show) {
    if (c.name) return c.name;
    if (c.kind === 'sound') return c.sound.fileName ? c.sound.fileName.replace(/\.[^.]+$/, '') : 'Sound (no file)';
    if (c.kind === 'video') {
      const v = c.visual;
      if (v.content === 'text') return 'Text: ' + (v.text || '').split('\n')[0].slice(0, 40);
      if (v.content === 'colour') return v.colour === '#000000' ? 'Black' : 'Colour ' + v.colour;
      if (v.content === 'spot') return 'Spotlight';
      return v.fileName ? v.fileName.replace(/\.[^.]+$/, '') : 'Video (no file)';
    }
    if (c.kind === 'fade') {
      const t = show && c.fade.target && Model.find(show, c.fade.target);
      return 'Fade ' + (t ? (t.num ? t.num + ' ' : '') + Model.title(t, show) : '(no target)');
    }
    if (c.kind === 'wait') return 'Wait ' + short(c.wait.duration);
    if (c.kind === 'group') return { all: 'Group', playlist: 'Playlist', random: 'Random' }[c.mode] || 'Group';
    if (Model.control.includes(c.kind)) {
      const t = show && c.ctl.target && Model.find(show, c.ctl.target);
      const verb = c.kind === 'arm' ? (c.ctl.arm ? 'Arm' : 'Disarm') : Model.kinds[c.kind].label;
      return verb + ' ' + (t ? (t.num ? t.num + ' ' : '') + Model.title(t, show) : '(no target)');
    }
    if (c.kind === 'midi') return 'MIDI ' + Midi.describe(c.midi);
    if (c.kind === 'mic') return 'Mic' + (c.mic.deviceName ? ': ' + c.mic.deviceName : '');
    return 'Memo';
  },
  /** Length for the list's Length column, or a word. */
  length(c) {
    if (c.kind === 'sound') {
      const s = c.sound; if (s.duration == null) return null;
      if (s.plays === 0) return 'loop';
      return ((s.end ?? s.duration) - s.start) * Math.max(1, s.plays) / (s.rate || 1);
    }
    if (c.kind === 'video') {
      const v = c.visual;
      if (v.content === 'media' && v.isMovie && v.duration != null) {
        if (v.plays === 0) return 'loop';
        return ((v.end ?? v.duration) - v.start) * Math.max(1, v.plays) / (v.rate || 1);
      }
      return v.clearAfter > 0 ? v.clearAfter : 'stays up';
    }
    if (c.kind === 'fade') return c.fade.duration;
    if (c.kind === 'wait') return c.wait.duration;
    if (c.kind === 'stop' && c.ctl.fade > 0) return c.ctl.fade;
    if (c.kind === 'mic') return 'live';
    return null;
  },
  /** Fills in anything an older or hand-edited show is missing. */
  migrate(show) {
    show.settings = Object.assign({ outputs: [], surfaces: [], fadeAllTime: 3, panicTime: 0.5 }, show.settings || {});
    const outs = show.settings.outputs;
    for (const s of show.settings.surfaces) {
      s.corners = s.corners || [[0, 0], [1, 0], [1, 1], [0, 1]]; s.masks = s.masks || []; if (s.brightness == null) s.brightness = 1;
      // Before boxes, each surface was its own projector: make it a projector with one box.
      if (!s.output || !outs.some(o => o.id === s.output)) {
        const o = { id: uid(), name: s.name || 'Projector ' + (outs.length + 1), screen: s.screen || 'window' };
        outs.push(o); s.output = o.id;
        if (/^Projector \d+$/.test(s.name || '')) s.name = 'Box 1';
      }
      delete s.screen;
    }
    for (const [c] of Model.walk(show.cues || [])) {
      const base = Model.newCue(c.kind);
      for (const k of ['sound', 'fade', 'wait', 'ctl', 'midi', 'mic']) if (base[k]) c[k] = Object.assign(base[k], c[k] || {});
      for (const k of ['armed', 'hotkey', 'midiIn', 'clockAt', 'second']) if (c[k] === undefined) c[k] = base[k];
      if (c.kind === 'group') for (const k of ['mode', 'shuffle', 'loopList']) if (c[k] === undefined) c[k] = base[k];
      if (c.kind === 'video') {
        const v = Object.assign(Model.newVisual(c.visual?.content || 'media'), c.visual || {});
        v.spot = Object.assign(Model.newVisual('spot').spot, v.spot || {});
        v.drift = Object.assign(Model.newVisual('media').drift, v.drift || {});
        c.visual = v;
      }
      if (c.kind === 'group') c.children = c.children || [];
      for (const k of ['delay', 'autoTime']) if (c[k] == null) c[k] = 0;
      if (!c.after) c.after = 'go';
    }
    if (!show.settings.clock) show.settings.clock = Clock.defaults();
    return show;
  }
};

const Engine = (() => {
  let show = null;
  let standby = null;           // id of the top-level cue standing by
  let runs = [];                // everything started and not yet finished
  let follows = [];             // pending "start next after N seconds"
  let rehearsal = false;
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  let prepared = new Map();     // cue id -> prepared sound handle
  let loadAt = 0;               // "load to time": GO starts the standby cue this many seconds in
  const played = new Map();     // random groups: group id -> child ids already played this round

  function top(id) { return show.cues.findIndex(c => c.id === id); }
  function nextTop(id) { const i = top(id); return i >= 0 && show.cues[i + 1] ? show.cues[i + 1].id : null; }

  function load(s) {
    stopAll(true);
    show = s;
    standby = show.cues[0]?.id || null;
    prepareUpcoming();
    emit();
  }

  /* ---------- GO ---------- */

  async function go() {
    await Sound.ensure();
    const c = standby && Model.find(show, standby);
    if (!c) return;
    standby = nextTop(c.id);
    const at = loadAt; loadAt = 0;
    fire(c, null, true, at);
    prepareUpcoming();
    emit();
  }

  /** Plays one cue without moving the standby and without following on. */
  async function playOnly(id) {
    await Sound.ensure();
    const c = Model.find(show, id);
    if (c) fire(c, null, false);
    emit();
  }

  /** offset: seconds into the cue to start from (load to time). It eats the delay first. */
  function fire(c, parent, isTop, offset = 0) {
    const wait = (c.delay || 0) - offset;
    const r = { iid: uid(), cue: c, parent, top: isTop, children: [], goAt: now(),
      startAt: now() + Math.max(0, wait) * 1000, lead: Math.max(0, -wait), state: 'delay', done: false, alive: true };
    runs.push(r);
    if (parent) parent.children.push(r);
    if (!(wait > 0)) start(r);
    return r;
  }

  function start(r) {
    const c = r.cue;
    r.state = 'run';
    r.t0 = now() - (r.lead || 0) * 1000;
    if (r.top && c.clock) Clock.startSection(c.clock);
    if (r.top && !rehearsal) {
      const nx = nextTop(c.id);
      if (c.after === 'auto' && nx) follows.push({ at: r.t0 + (c.autoTime || 0) * 1000, expect: nx, src: r.iid });
      if (c.after === 'follow' && nx) r.followOnDone = nx;
    }
    // A disarmed cue does nothing, but what it continues into still happens
    if (c.armed === false) { finish(r); retire(r); return; }
    switch (c.kind) {
      case 'sound': startSound(r); break;
      case 'video': startVisual(r); break;
      case 'group': startGroup(r); break;
      case 'fade': startFade(r); break;
      case 'wait': break;
      case 'mic': startMic(r); break;
      case 'midi':
        Midi.send(c.midi, c.midi.port).then(ok => { if (!ok) { r.error = 'no MIDI output'; emit(); } });
        finish(r); retire(r); break;
      default:
        if (Model.control.includes(c.kind)) { control(r); finish(r); retire(r); }
        else { finish(r); retire(r); }
    }
  }

  /* ---------- groups ----------
     all: every cue inside starts together (QLab's timeline).
     playlist: one after another, each when the one before is done; can shuffle and loop.
     random: one cue inside, at random, each played once before any repeats. */
  function startGroup(r) {
    const c = r.cue, kids = c.children.filter(ch => ch.armed !== false);
    if (!kids.length) { finish(r); retire(r); return; }
    if (c.mode === 'random') {
      let done = played.get(c.id) || new Set();
      let pool = kids.filter(ch => !done.has(ch.id));
      if (!pool.length) { done = new Set(); pool = kids.filter(ch => kids.length < 2 || ch.id !== done.last); }
      const pick = pool[Math.floor(Math.random() * pool.length)];
      done.add(pick.id); done.last = pick.id; played.set(c.id, done);
      fire(pick, r, false, r.lead);
    } else if (c.mode === 'playlist') {
      r.order = c.shuffle ? shuffle(kids) : kids; r.pi = 0; r.cycleT0 = now();
      fire(r.order[0], r, false, r.lead);
    } else kids.forEach(ch => fire(ch, r, false, r.lead));
  }
  function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function nextInPlaylist(p) {
    if (p.stopping || !p.alive) return;
    p.pi++;
    if (p.pi >= p.order.length) {
      // loop round again, unless the whole list went by at once (missing files would spin)
      if (!p.cue.loopList || now() - p.cycleT0 < 300) { finish(p); return; }
      p.order = p.cue.shuffle ? shuffle(p.order) : p.order; p.pi = 0; p.cycleT0 = now();
    }
    fire(p.order[p.pi], p, false);
  }

  /* ---------- cues that act on other cues ---------- */
  function topOf(id) { let c = Model.find(show, id), p; while (c && (p = Model.parentOf(show, c.id))) c = p; return c; }
  function control(r) {
    const c = r.cue, t = c.ctl.target && Model.find(show, c.ctl.target);
    if (!t) { r.error = 'no target'; return; }
    const of = runs.filter(x => x.alive && x.cue.id === t.id);
    switch (c.kind) {
      case 'start': {
        const paused = of.filter(x => x.paused);
        if (paused.length) paused.forEach(resumeRun); else fire(t, null, false);
        break;
      }
      case 'stop': of.filter(x => !x.stopping).forEach(x => stop(x, c.ctl.fade ?? undefined)); break;
      case 'pause': of.forEach(pauseRun); break;
      case 'devamp': runs.filter(x => x.alive && (x.cue.id === t.id || ancestorIs(x, t.id))).forEach(devamp); break;
      case 'goto': { const tp = topOf(t.id); if (tp) { standby = tp.id; loadAt = 0; prepareUpcoming(); } break; }
      case 'arm': t.armed = !!c.ctl.arm; if (typeof UI !== 'undefined') UI.changed(false); break;
    }
  }
  /** Leave the loop: a looping sound plays on to the end of its file; a looping movie ends after this pass. */
  function devamp(r) {
    r.devamp = true;
    if (r.snd?.el && r.cue.kind === 'sound') r.snd.el.loop = false;
    if (r.vis && r.cue.visual.isMovie && r.vis.devampK == null) r.vis.devampK = moviePos(r).k;
  }

  /* ---------- pause ---------- */
  function pauseRun(r) {
    if (!r.alive || r.paused || r.stopping) return;
    r.paused = true; r.pausedAt = now();
    if (r.snd?.el) r.snd.el.pause();
    if (r.snd?.live) Sound.fadeTo(r.snd, SILENCE_DB, 0.05);
    r.children.forEach(pauseRun);
    emit();
  }
  function resumeRun(r) {
    if (!r.paused) return;
    const d = now() - r.pausedAt;
    r.paused = false;
    for (const k of ['t0', 'startAt', 'goAt', 'fadeEnd']) if (r[k] != null) r[k] += d;
    if (r.vis) { r.vis.mediaT0 += d; for (const k of ['fade', 'drift', 'move', 'viewFade']) if (r.vis[k]) r.vis[k].t0 += d; }
    for (const f of follows) if (f.src === r.iid) f.at += d;
    if (r.snd?.el && !r.vis?.ended) r.snd.el.play().catch(() => { });
    if (r.snd?.live) Sound.fadeTo(r.snd, r.cue.mic.db, 0.05);
    r.children.forEach(resumeRun);
    emit();
  }
  const anyRunning = () => runs.some(r => r.alive && !r.paused && !r.stopping);
  function pauseAll() { runs.filter(r => r.alive && !r.parent).forEach(pauseRun); }
  function resumeAll() { runs.filter(r => r.alive && !r.parent && r.paused).forEach(resumeRun); }
  /** P: pause everything, or carry on if everything is paused. */
  function togglePause() { if (anyRunning()) pauseAll(); else resumeAll(); }

  /* ---------- triggers (hotkey, MIDI, time of day) ---------- */
  async function trigger(id) {
    const c = show && Model.find(show, id); if (!c) return;
    const live = runs.filter(x => x.alive && x.cue.id === id && !x.stopping);
    if (live.length) {
      const sec = c.second || 'nothing';
      if (sec === 'nothing') return;
      if (sec === 'stop') { live.forEach(x => stop(x)); return; }
      if (sec === 'restart') live.forEach(x => stop(x, 0.05));
    }
    await Sound.ensure();
    fire(c, null, false);
    emit();
  }

  /* ---------- live input ---------- */
  async function startMic(r) {
    const m = r.cue.mic;
    await Sound.ensure();
    try {
      const h = await Sound.prepareMic(m.device);
      if (!r.alive || r.stopping) { Sound.stop(h); return; }
      r.snd = Sound.play(h, { db: m.db, fadeIn: r.lead ? 0 : m.fadeIn, route: m.route, pan: m.pan });
    } catch (e) { r.error = 'microphone not allowed'; finish(r); retire(r); }
    emit();
  }

  /** The cue's own job is over (for follows and groups). It may still be on screen. */
  function finish(r) {
    if (r.done) return;
    r.done = true;
    if (r.followOnDone && standby === r.followOnDone && !rehearsal) go();
    const p = r.parent;
    if (p && p.cue.kind === 'group' && p.cue.mode === 'playlist') nextInPlaylist(p);
    else if (p && p.children.every(ch => ch.done)) finish(p);
    emit();
  }
  /** Gone completely: no sound, no picture. */
  function retire(r) {
    r.alive = false;
    if (!r.done) finish(r);
    runs = runs.filter(x => x !== r || x.children.some(ch => ch.alive));
    if (r.parent && !r.parent.children.some(ch => ch.alive) && r.parent.done) retire(r.parent);
    emit();
  }

  /* ---------- sound ---------- */

  function soundOpts(s) {
    const len = (s.end ?? s.duration ?? Infinity) - (s.start || 0);
    const wholeLoop = s.plays !== 1 && !(s.start > 0) && s.end == null;
    return { len, wholeLoop };
  }

  async function startSound(r) {
    const s = r.cue.sound;
    const url = s.file && await Store.url(s.file);
    if (!url) { r.error = 'missing file'; finish(r); retire(r); return; }
    let h = prepared.get(r.cue.id);
    if (h && h.url === url && !h.used) { h.used = true; prepared.delete(r.cue.id); }
    else h = Sound.prepare(url);
    const { wholeLoop, len } = soundOpts(s);
    // Load to time: start part-way in (counting the plays already gone by)
    let into = (r.lead || 0) * (s.rate || 1), k = 0;
    if (into > 0 && isFinite(len) && len > 0) { k = Math.floor(into / len); into -= k * len; if (s.plays !== 0 && k >= s.plays) { Sound.stop(h); finish(r); retire(r); return; } }
    if (!r.alive) return;
    r.snd = Sound.play(h, { db: s.db, fadeIn: r.lead > 0 ? 0 : s.fadeIn, route: s.route, start: (s.start || 0) + into, loop: wholeLoop && s.plays === 0,
      pan: s.pan, rate: s.rate, pitch: s.pitch, shape: s.shape });
    if (r.paused) r.snd.el.pause();
    r.playIndex = k;
    r.snd.el.addEventListener('ended', () => {
      if (r.stopping || !r.alive) return;
      // A file with no end point and a play count: ended events count the plays.
      r.playIndex++;
      if (!r.devamp && (s.plays === 0 || r.playIndex < s.plays)) { r.snd.el.currentTime = s.start || 0; r.snd.el.play(); }
      else endSound(r);
    });
  }

  function endSound(r) { Sound.stop(r.snd); retire(r); }

  function tickSound(r) {
    const s = r.cue.sound, el = r.snd?.el;
    if (!el || r.stopping) return;
    if (s.end != null && el.currentTime >= s.end && !r.devamp) {
      r.playIndex++;
      if (s.plays === 0 || r.playIndex < s.plays) el.currentTime = s.start || 0;
      else { endSound(r); return; }
    }
    // Fade out at the end: on the last time through, start fading this long before it finishes
    if (s.endFade > 0 && !r.endFading && (r.devamp || (s.plays !== 0 && r.playIndex >= s.plays - 1))) {
      const endPos = r.devamp ? (s.duration ?? el.duration) : (s.end ?? s.duration ?? el.duration);
      const left = (endPos - el.currentTime) / (el.playbackRate || 1);
      if (isFinite(left) && left <= s.endFade) { r.endFading = true; Sound.fadeTo(r.snd, SILENCE_DB, Math.max(0.05, left), 'smooth'); }
    }
  }

  /* ---------- pictures ---------- */

  async function startVisual(r) {
    const v = r.cue.visual;
    const lead = (r.lead || 0) * 1000;
    r.vis = { opacity: 0, fade: { from: 0, to: v.opacity, t0: now() - lead, dur: (v.fadeIn || 0) * 1000 }, mediaT0: now() - lead, wraps: 0, rate: v.rate || 1,
      view: { zoom: v.zoom ?? 1, x: v.x || 0, y: v.y || 0 } };
    const d = v.drift;
    if (d && d.time > 0 && (d.zoom != null || d.x != null || d.y != null)) r.vis.drift = { t0: now() - lead, dur: d.time * 1000 };
    // Replaces the picture in its box: whatever else is up on the same box fades out as this fades in
    if (v.replace) {
      const sf = Projection.surfaceOf(v);
      for (const o of runs) if (o !== r && o.alive && o.vis && !o.stopping && Projection.surfaceOf(o.cue.visual) === sf) stop(o, v.fadeIn || 0);
    }
    if (v.content === 'spot') {
      r.vis.spot = { x: v.spot.x, y: v.spot.y, size: v.spot.size };
      if (v.spot.moveTime > 0 && (v.spot.toX != null || v.spot.toSize != null))
        r.vis.move = { t0: now(), dur: v.spot.moveTime * 1000 };
    }
    if (v.content === 'media') {
      r.vis.url = v.file ? await Store.url(v.file) : null;
      if (!r.vis.url) { r.error = 'missing file'; finish(r); retire(r); return; }
      if (v.isMovie && v.playSound) {
        r.snd = Sound.play(Sound.prepare(r.vis.url), { db: v.db, fadeIn: v.fadeIn, route: v.route, start: v.start || 0, loop: false, rate: v.rate, pitch: false });
      }
    }
    if (!(v.content === 'media' && v.isMovie) && !(v.clearAfter > 0)) finish(r);   // stays up: done for follows
  }

  /** Where a movie should be right now, and whether it has finished all its plays. */
  function moviePos(r) {
    const v = r.cue.visual;
    const len = Math.max(0.05, (v.end ?? v.duration ?? 1e9) - (v.start || 0));
    const el = (now() - r.vis.mediaT0) / 1000 * (v.rate || 1);
    const k = Math.floor(el / len);
    if ((v.plays !== 0 && k >= v.plays) || (r.vis.devampK != null && k > r.vis.devampK)) return { pos: (v.end ?? v.duration ?? 0), ended: true, k };
    return { pos: (v.start || 0) + (el - k * len), ended: false, k };
  }

  function tickVisual(r) {
    const v = r.cue.visual, vis = r.vis;
    if (!vis) return;
    const f = vis.fade;
    if (f) {
      const k = f.dur > 0 ? clamp((now() - f.t0) / f.dur, 0, 1) : 1;
      vis.opacity = f.from + (f.to - f.from) * ease(k, f.shape);
      if (k >= 1) { vis.fade = null; if (f.thenStop) { if (r.snd) Sound.stop(r.snd); retire(r); return; } }
    }
    if (vis.viewFade) {   // a fade cue moving or zooming the picture
      const g = vis.viewFade, k = g.dur > 0 ? clamp((now() - g.t0) / g.dur, 0, 1) : 1, e = ease(k, g.shape);
      vis.view = { zoom: g.from.zoom + (g.to.zoom - g.from.zoom) * e, x: g.from.x + (g.to.x - g.from.x) * e, y: g.from.y + (g.to.y - g.from.y) * e };
      if (k >= 1) vis.viewFade = null;
    }
    if (vis.drift) {   // slow zoom: straight and steady, like a rostrum camera
      const k = clamp((now() - vis.drift.t0) / vis.drift.dur, 0, 1), d = v.drift;
      const z0 = v.zoom ?? 1, x0 = v.x || 0, y0 = v.y || 0;
      vis.view = { zoom: z0 + ((d.zoom ?? z0) - z0) * k, x: x0 + ((d.x ?? x0) - x0) * k, y: y0 + ((d.y ?? y0) - y0) * k };
      if (k >= 1) vis.drift = null;
    }
    if (vis.move) {
      const k = clamp((now() - vis.move.t0) / vis.move.dur, 0, 1), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const s = v.spot;
      vis.spot = { x: s.x + ((s.toX ?? s.x) - s.x) * e, y: s.y + ((s.toY ?? s.y) - s.y) * e, size: s.size + ((s.toSize ?? s.size) - s.size) * e };
      if (k >= 1) vis.move = null;
    }
    if (v.content === 'media' && v.isMovie && !vis.ended) {
      const m = moviePos(r);
      vis.pos = m.pos;
      if (m.k !== vis.wraps && !m.ended) { vis.wraps = m.k; if (r.snd) r.snd.el.currentTime = m.pos; }
      else if (r.snd && !r.stopping && Math.abs(r.snd.el.currentTime - m.pos) > 0.3 && !r.snd.el.seeking) r.snd.el.currentTime = m.pos;
      if (v.endFade > 0 && !vis.endFading && !r.stopping && (v.plays !== 0 || vis.devampK != null)) {
        const len = Math.max(0.05, (v.end ?? v.duration ?? 1e9) - (v.start || 0));
        const passes = vis.devampK != null ? vis.devampK + 1 : v.plays;
        const left = (len * passes - (now() - vis.mediaT0) / 1000 * (v.rate || 1)) / (v.rate || 1);
        if (left <= v.endFade) {
          vis.endFading = true;
          vis.fade = { from: vis.opacity, to: 0, t0: now(), dur: Math.max(0.05, left) * 1000 };
          if (r.snd) Sound.fadeTo(r.snd, SILENCE_DB, Math.max(0.05, left), 'smooth');
        }
      }
      if (m.ended) {
        vis.ended = true; vis.pos = m.pos;
        if (r.snd) { Sound.stop(r.snd); r.snd = null; }
        finish(r);
        if (v.atEnd === 'clear') { retire(r); return; }
      }
    }
    if (v.clearAfter > 0 && !r.stopping && (now() - r.t0) / 1000 >= v.clearAfter) stop(r);
  }

  /* ---------- fades ---------- */

  function targets(id) {
    return runs.filter(x => x.alive && !x.stopping && (x.cue.id === id || ancestorIs(x, id)) && ['sound', 'video', 'mic'].includes(x.cue.kind));
  }
  const ease = (k, shape) => shape === 'smooth' ? (1 - Math.cos(Math.PI * k)) / 2 : k;
  function ancestorIs(r, id) { for (let p = r.parent; p; p = p.parent) if (p.cue.id === id) return true; return false; }

  function startFade(r) {
    const f = r.cue.fade, d = f.duration || 0;
    for (const t of targets(f.target)) {
      if (t.snd && (f.changeSound || f.stop)) Sound.fadeTo(t.snd, f.stop ? SILENCE_DB : f.db, d, f.shape);
      if (t.vis && (f.changePicture || f.stop)) {
        t.vis.fade = { from: t.vis.opacity, to: f.stop ? 0 : f.opacity, t0: now(), dur: d * 1000, shape: f.shape };
      }
      if (t.vis && f.changeView && !f.stop) {
        t.vis.drift = null;
        t.vis.viewFade = { from: Object.assign({}, t.vis.view), to: { zoom: f.zoom ?? 1, x: f.x || 0, y: f.y || 0 }, t0: now(), dur: d * 1000, shape: f.shape };
      }
      if (f.stop) {
        t.stopping = true;
        setTimeout(() => { if (t.snd) Sound.stop(t.snd); retire(t); }, d * 1000 + 30);
      }
    }
    r.fadeEnd = now() + d * 1000;
  }

  /* ---------- stopping ---------- */

  /** Stops one running cue, using its own fade-out time unless one is given. */
  function stop(r, sec) {
    if (!r.alive || r.stopping) return;
    if (r.paused) resumeRun(r);
    if (r.state === 'delay') { retire(r); return; }
    r.stopping = true;
    if (r.cue.kind === 'group') { r.children.forEach(ch => stop(ch, sec)); retire(r); return; }
    const own = r.cue.kind === 'sound' ? r.cue.sound.fadeOut : r.cue.kind === 'video' ? r.cue.visual.fadeOut : r.cue.kind === 'mic' ? r.cue.mic.fadeOut : 0;
    const t = sec ?? own ?? 0;
    if (r.snd) Sound.fadeTo(r.snd, SILENCE_DB, t);
    if (r.vis) r.vis.fade = { from: r.vis.opacity, to: 0, t0: now(), dur: t * 1000, thenStop: true };
    if (!r.vis) setTimeout(() => { if (r.snd) Sound.stop(r.snd); retire(r); }, t * 1000 + 30);
    emit();
  }

  function fadeAll() {
    follows = [];
    const t = show?.settings.fadeAllTime ?? 3;
    runs.filter(r => r.alive && !r.parent).forEach(r => stop(r, t));
  }

  let lastPanic = 0;
  /** Quick fade of everything. Twice within 1.5 s stops instantly, unless soft (the deck's key). */
  function panic(soft) {
    follows = [];
    const hard = !soft && now() - lastPanic < 1500;
    lastPanic = now();
    if (hard) { stopAll(true); return; }
    const t = show?.settings.panicTime ?? 0.5;
    runs.filter(r => r.alive && !r.parent).forEach(r => { if (r.paused) resumeRun(r); r.stopping = false; stop(r, t); });
  }

  function stopAll(instant) {
    follows = [];
    for (const r of runs) { if (r.snd) Sound.stop(r.snd); r.alive = false; r.done = true; }
    runs = [];
    emit();
  }

  /* ---------- the clock ---------- */

  function tick() {
    if (!show) return;
    const t = now();
    for (const r of [...runs]) {
      if (!r.alive || r.paused) continue;
      if (r.state === 'delay' && t >= r.startAt) start(r);
      if (r.state !== 'run') continue;
      if (r.cue.kind === 'sound') tickSound(r);
      else if (r.cue.kind === 'video') tickVisual(r);
      else if (r.cue.kind === 'wait' && t - r.t0 >= r.cue.wait.duration * 1000) { finish(r); retire(r); }
      else if (r.cue.kind === 'fade' && t >= r.fadeEnd) { finish(r); retire(r); }
    }
    applyDucking();
    const due = follows.filter(f => t >= f.at);
    if (due.length) {
      follows = follows.filter(f => t < f.at);
      for (const f of due) if (standby === f.expect) go();
    }
  }
  setInterval(tick, 15);

  /* Ducking: while a sound set to duck others is playing, every other sound is lowered by its
     amount (the deepest one wins), and comes back up when it stops. */
  function applyDucking() {
    const duckers = runs.filter(r => r.alive && r.state === 'run' && !r.stopping && r.snd && r.cue.kind === 'sound' && r.cue.sound.duck < 0);
    for (const r of runs) {
      if (!r.alive || !r.snd) continue;
      let db = 0, time = 1;
      for (const d of duckers) if (d !== r && d.cue.sound.duck < db) { db = d.cue.sound.duck; time = d.cue.sound.duckTime ?? 1; }
      if (r.duckDb === undefined) r.duckDb = 0;
      if (db !== r.duckDb) { const up = db > r.duckDb; r.duckDb = db; Sound.duck(r.snd, db, up ? Math.max(time, 0.5) : time); }
    }
  }

  /* Gets the sound for the cue standing by (and its group) ready, so GO is instant. */
  async function prepareUpcoming() {
    if (!show || !Sound.ready) return;
    const c = standby && Model.find(show, standby);
    const want = new Set();
    if (c) for (const [x] of Model.walk([c])) if (x.kind === 'sound' && x.sound.file) want.add(x.id);
    for (const [id, h] of prepared) if (!want.has(id)) { Sound.stop(h); prepared.delete(id); }
    for (const id of want) {
      if (prepared.has(id)) continue;
      const x = Model.find(show, id);
      const url = await Store.url(x.sound.file);
      if (url && !prepared.has(id)) prepared.set(id, Sound.prepare(url));
    }
  }

  /** Seconds a run has been playing, and its length if known. */
  function timing(r) {
    const c = r.cue;
    const t = r.paused ? r.pausedAt : now();
    if (r.state === 'delay') return { elapsed: (t - r.goAt) / 1000, total: c.delay, label: 'delay', paused: r.paused };
    const el = (t - r.t0) / 1000;
    if (c.kind === 'mic') return { elapsed: el, live: true, paused: r.paused };
    if (c.kind === 'sound') {
      const s = c.sound;
      if (s.duration == null) return { elapsed: el };
      if (s.plays === 0) return { elapsed: el, loop: true };
      return { elapsed: el, total: ((s.end ?? s.duration) - s.start) * Math.max(1, s.plays) / (s.rate || 1) };
    }
    if (c.kind === 'video') {
      const v = c.visual;
      if (v.clearAfter > 0) return { elapsed: el, total: v.clearAfter };
      if (v.isMovie && v.duration != null) return v.plays === 0 ? { elapsed: el, loop: true } : { elapsed: el, total: ((v.end ?? v.duration) - v.start) * Math.max(1, v.plays) / (v.rate || 1) };
      return { elapsed: el, up: true };
    }
    if (c.kind === 'wait') return { elapsed: el, total: c.wait.duration };
    if (c.kind === 'fade') return { elapsed: el, total: c.fade.duration };
    return { elapsed: el };
  }

  return {
    load, go, playOnly, stop, fadeAll, panic, stopAll, timing, prepareUpcoming,
    pauseRun, resumeRun, pauseAll, resumeAll, togglePause, trigger, devamp,
    get anyPaused() { return runs.some(r => r.alive && r.paused); },
    /** Load to time: seconds into the standby cue that the next GO starts from. */
    get loadAt() { return loadAt; }, set loadAt(v) { loadAt = Math.max(0, +v || 0); emit(); },
    /** Seconds until the cue standing by starts by itself (an auto-follow), or null. */
    get autoIn() { const f = follows.find(x => x.expect === standby); return f ? Math.max(0, (f.at - now()) / 1000) : null; },
    get show() { return show; },
    get standby() { return standby; },
    set standby(id) { if (id !== standby) loadAt = 0; standby = id; prepareUpcoming(); emit(); },
    get runs() { return runs; },
    get rehearsal() { return rehearsal; },
    set rehearsal(v) { rehearsal = v; if (v) follows = []; emit(); },
    /** Runs for the "playing" list: top-level ones still alive. */
    playing: () => runs.filter(r => r.alive && (!r.parent || !r.parent.alive)),
    /** Pictures currently on screen, oldest first. */
    visuals: () => runs.filter(r => r.alive && r.vis && r.state === 'run'),
    isRunning: id => runs.some(r => r.alive && r.cue.id === id),
    onChange: f => listeners.add(f),
    changed: emit
  };
})();
