/* Standby AV: projection, main-page side.
   A projector (an "output") is one window, on its screen or as a test window. It holds one or
   more boxes ("surfaces"), each a separately corner-pinned area of its picture. This works out
   what every box should show from the running video cues, and sends it to the projector
   windows and to the small previews in the page, about 60 times a second. */
'use strict';

const Projection = (() => {
  const wins = new Map();        // output id -> Window
  const previews = new Map();    // element -> { surfaceId, flat }
  const grid = new Set();        // box (surface) ids showing the test grid
  let details = null;            // ScreenDetails (Window Management API)
  let bo = { on: false, v: 0, from: 0, t0: 0, dur: 1000 };
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());

  const show = () => Engine.show;
  const surfaces = () => show()?.settings.surfaces || [];
  const outputs = () => show()?.settings.outputs || [];
  const boxesOn = id => surfaces().filter(s => s.output === id);
  /** Every box a video cue shows on, in the show's order. Deleted boxes don't count; if none are left, the first box. */
  function surfacesOf(v) {
    const all = surfaces(), also = v?.also || [];
    if (!v || (!v.surface && !also.length)) return all.slice(0, 1);
    const want = new Set(also).add(v.surface || all[0]?.id), found = all.filter(s => want.has(s.id));
    return found.length ? found : all.slice(0, 1);
  }
  const labels = v => surfacesOf(v).map(s => Model.surfaceLabel(show(), s)).join(' and ');

  async function loadScreens(ask) {
    if (!('getScreenDetails' in window)) return null;
    try {
      if (!ask) {
        const p = await navigator.permissions.query({ name: 'window-management' }).catch(() => null);
        if (!p || p.state !== 'granted') return null;
      }
      details = await window.getScreenDetails();
      details.addEventListener('screenschange', () => emit());
      emit();
      return details;
    } catch (e) { return null; }
  }

  function screens() { return details ? details.screens : []; }
  function screenFor(o) { return !o || o.screen === 'window' || o.screen === 'wireless' ? null : screens().find(s => s.label === o.screen) || null; }

  const wireless = o => o?.screen === 'wireless' && typeof Wireless !== 'undefined';

  function status(sf) {
    if (wireless(sf)) return Wireless.status(sf);
    const open = isOpen(sf.id);
    if (sf.screen === 'window') return open ? 'Test window open' : 'Test window (closed)';
    if (!details) return 'Allow screen access to find projectors';
    const sc = screenFor(sf);
    if (!sc) return `“${sf.screen}” isn't connected`;
    return (open ? 'Open on ' : 'Ready: ') + sc.label + ` (${sc.width}×${sc.height})`;
  }

  /** Must be called from a click (Chrome only lets a click open a window). */
  function open(sf) {
    if (wireless(sf)) { Wireless.showLink(sf); return; }
    let feat;
    const sc = screenFor(sf);
    if (sc) feat = `popup=1,left=${sc.left},top=${sc.top},width=${sc.width},height=${sc.height}`;
    else feat = `popup=1,left=${screenX + 60},top=${screenY + 80},width=960,height=540`;
    const w = window.open('projector.html', 'sav-' + sf.id, feat);
    if (!w) { toast('Chrome blocked the projector window. Allow pop-ups for this site, then try again.', 5000); return; }
    wins.set(sf.id, w);
    if (sc) setTimeout(() => { try { w.moveTo(sc.left, sc.top); w.resizeTo(sc.width, sc.height); } catch (e) { } }, 300);
    emit();
  }
  function close(id) { const w = wins.get(id); if (w && !w.closed) w.close(); wins.delete(id); emit(); }
  function isOpen(id) {
    const o = outputs().find(x => x.id === id);
    if (wireless(o)) return Wireless.connected(id);
    const w = wins.get(id); return !!w && !w.closed;
  }
  function openAll() { outputs().forEach(o => { if (!wireless(o) && !isOpen(o.id)) open(o); }); }

  function setBlackout(on, fade = 1) {
    if (on === bo.on) return;
    bo = { on, v: bo.v, from: bo.v, t0: now(), dur: fade * 1000 };
    emit();
  }

  function items(sfId) {
    const out = [];
    for (const r of Engine.visuals()) {
      const v = r.cue.visual;
      if (!surfacesOf(v).some(s => s.id === sfId)) continue;
      const l = r.vis.left?.get(sfId);   // another cue took this box over
      const k = !l ? 1 : l.dur > 0 ? 1 - clamp((now() - l.t0) / l.dur, 0, 1) : 0;
      if (k <= 0) continue;
      if (v.content === 'media' && !r.vis.url) continue;
      if (v.content === 'camera' && !r.vis.stream) continue;
      out.push({ iid: r.iid, content: v.content, url: r.vis.url, file: v.content === 'media' ? v.file : null, run: !r.paused, isMovie: v.isMovie, pos: r.vis.pos ?? null,
        lo: v.start || 0, hi: v.end ?? v.duration ?? null,
        playing: v.isMovie && !r.vis.ended && !r.paused, opacity: r.vis.opacity * k, fit: v.fit, text: v.text, textSize: v.textSize,
        textColor: v.textColor, align: v.align, bg: v.bg, colour: v.colour, spot: r.vis.spot, soft: v.spot.soft,
        view: r.vis.view || { zoom: 1, x: 0, y: 0 }, rotate: v.rotate || 0, flipH: !!v.flipH, flipV: !!v.flipV,
        bright: v.bright ?? 1, contrast: v.contrast ?? 1, sat: v.sat ?? 1, tint: v.tint, tintAmt: v.tintAmt ?? 0.4, rate: v.rate || 1, stream: r.vis.stream || null,
        blur: v.blur || 0, invert: v.invert || 0, sepia: v.sepia || 0, hue: v.hue || 0, shape: v.shape || 'none', vignette: v.vignette || 0, crop: v.crop || null,
        motion: v.textMotion || 'none', time: v.textTime || 10, loop: !!v.textLoop, t: ((r.paused ? r.pausedAt : now()) - r.vis.mediaT0) / 1000 });
    }
    return out;
  }

  function frame() {
    const k = bo.dur > 0 ? clamp((now() - bo.t0) / bo.dur, 0, 1) : 1;
    bo.v = bo.from + ((bo.on ? 1 : 0) - bo.from) * k;
    const boxes = new Map(surfaces().map(sf => [sf.id, { surface: sf, items: items(sf.id), grid: grid.has(sf.id) }]));
    for (const o of outputs()) {
      const st = { output: o, boxes: boxesOn(o.id).map(sf => boxes.get(sf.id)), blackout: bo.v };
      if (wireless(o)) { try { Wireless.frame(o, st); } catch (e) { console.warn(e); } continue; }
      const w = wins.get(o.id);
      if (w && !w.closed) { try { w.PJ?.render(st); } catch (e) { } }
    }
    for (const [el, p] of previews) {
      if (!el.isConnected) { previews.delete(el); continue; }
      let st;
      if (p.surfaceId) { const b = boxes.get(p.surfaceId); if (!b) continue; st = { boxes: [b], blackout: bo.v }; }
      else {
        const o = outputs().find(x => x.id === p.outputId); if (!o) continue;
        st = { output: o, boxes: boxesOn(o.id).map(sf => (p.grid && !boxes.get(sf.id).items.length) ? Object.assign({}, boxes.get(sf.id), { grid: true }) : boxes.get(sf.id)), blackout: bo.v };
      }
      try { el.contentWindow?.PJ?.render(st); } catch (e) { }
    }
  }
  let lastFrame = 0;
  (function loop() { lastFrame = now(); frame(); requestAnimationFrame(loop); })();
  // Keep going if Chrome slows or stops animation frames (this tab hidden, or its window covered):
  // fades carry on, and wireless screens still get GO at once.
  setInterval(() => { if (now() - lastFrame > 30) { lastFrame = now(); frame(); } }, 16);

  return {
    loadScreens, screens, status, frameNow: () => { lastFrame = now(); frame(); }, open, close, isOpen, openAll, setBlackout, surfacesOf, labels,
    get blackout() { return bo.on; },
    get hasScreenAccess() { return !!details; },
    get supported() { return 'getScreenDetails' in window; },
    gridOn: id => grid.has(id),
    setGrid(id, on) { if (on) grid.add(id); else grid.delete(id); emit(); },
    /** A preview <iframe>: of one box, flat (load it with ?preview&flat), or of a whole projector. */
    previewBox(el, surfaceId) { previews.set(el, { surfaceId }); },
    previewOutput(el, outputId, opts = {}) { previews.set(el, { outputId, grid: !!opts.grid }); },
    outputSize(o) { if (wireless(o)) return Wireless.size(o.id) || [1920, 1080]; const sc = screenFor(o); return sc ? [sc.width, sc.height] : [1920, 1080]; },
    boxesOn,
    onChange: f => listeners.add(f)
  };
})();
