/* Standby AV: live-stream compositor for wireless projectors set to "Live stream".
   Instead of copying the media files to the phone, this computer draws what each box shows
   (unwarped, the shape of the screen, up to 1280 px on the long side) into a canvas, 30 times a
   second, and js/wireless.js sends each canvas as a WebRTC video track. The phone only plays
   the video inside the box's corner pin, masks and soft edges.
   It draws from the same per-item state Projection gives projector.js (see Projection.items),
   so what the stream shows matches a projector window: fit/fill/stretch, opacity, zoom and
   position, rotation and flips, colour filters, tint, vignette, shape and crop, text (still and
   moving), colour, spotlight, and the box's brightness and blackout. */
'use strict';

const Stream = (() => {
  const FPS = 30, LONG = 1280;
  const comps = new Map();     // `${pid}|${boxId}` -> { canvas, ctx, track, stream, w, h, at }
  const srcs = new Map();      // item iid -> { el, key, used }
  const sizes = new Map();     // pid -> [w, h] of the canvases
  const lastDraw = new Map();  // pid -> ms
  const FONT = 'system-ui,-apple-system,"Helvetica Neue",sans-serif';
  let scratch = null, sctx = null;
  const even = v => Math.max(2, Math.round(v / 2) * 2);

  /** Canvas size for a screen of w×h CSS px at dpr: its real pixels, at most 1280 on the long side. */
  function sizeFor(w, h, dpr) {
    w = (w || 1920) * (dpr || 1); h = (h || 1080) * (dpr || 1);
    const k = Math.min(1, LONG / Math.max(w, h));
    return [even(w * k), even(h * k)];
  }
  function setSize(pid, w, h) {
    const s = sizes.get(pid);
    if (s && s[0] === w && s[1] === h) return;
    sizes.set(pid, [w, h]);
    for (const [k, c] of comps) if (k.startsWith(pid + '|')) { c.canvas.width = w; c.canvas.height = h; c.w = w; c.h = h; }
  }

  function comp(pid, boxId) {
    const k = pid + '|' + boxId;
    let c = comps.get(k);
    if (c) return c;
    const [w, h] = sizes.get(pid) || [1280, 720];
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    const stream = canvas.captureStream(FPS), track = stream.getVideoTracks()[0];
    try { track.contentHint = 'motion'; } catch (e) { }
    c = { canvas, ctx, stream, track, w, h, pid, boxId };
    comps.set(k, c);
    return c;
  }
  /** Drops the canvases of boxes no longer streamed (keep = set of `${pid}|${boxId}`). */
  function prune(keep) {
    for (const [k, c] of comps) if (!keep.has(k)) { try { c.track.stop(); } catch (e) { } comps.delete(k); }
  }

  /* ---------- the pictures and videos, as elements in this page ---------- */
  function source(it) {
    const key = it.content === 'camera' ? 'cam|' + (it.stream?.id || '') : (it.isMovie ? 'v|' : 'i|') + it.url;
    let s = srcs.get(it.iid);
    if (s && s.key === key) { s.used = true; return s; }
    if (s) drop(s);
    let el;
    if (it.content === 'camera') {
      el = document.createElement('video'); el.muted = true; el.playsInline = true; el.autoplay = true;
      el.srcObject = it.stream; el.play().catch(() => { });
    } else if (it.isMovie) {
      el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'auto'; el.src = it.url;
    } else { el = new Image(); el.src = it.url; }
    s = { el, key, used: true };
    srcs.set(it.iid, s);
    return s;
  }
  function drop(s) { const v = s.el; if (v.pause) { v.pause(); v.srcObject = null; v.removeAttribute('src'); v.load?.(); } }

  /** Keeps a video in step with the cue, like projector.js does in a projector window. */
  function syncVideo(v, it) {
    if (it.pos != null && v.readyState >= 1 && !v.seeking) {
      const d = it.pos - v.currentTime;
      if (it.playing && !v.paused) {
        if (Math.abs(d) > 0.3) v.currentTime = it.pos + 0.05;
        else if (Math.abs(d) > 0.03) { const want = (it.rate || 1) * (1 + Math.max(-0.1, Math.min(0.1, d * 0.8))); if (Math.abs(v.playbackRate - want) > 0.001) v.playbackRate = want; }
        else if (Math.abs(v.playbackRate - (it.rate || 1)) > 0.001) v.playbackRate = it.rate || 1;
      } else if (Math.abs(d) > 0.04) v.currentTime = it.pos;
    }
    if (it.playing && v.paused) v.play().catch(() => { });
    if (!it.playing && !v.paused) v.pause();
  }

  /* ---------- drawing one item ---------- */
  function mediaSize(el) { return el.videoWidth ? [el.videoWidth, el.videoHeight] : el.naturalWidth ? [el.naturalWidth, el.naturalHeight] : null; }
  const ready = el => el.tagName === 'VIDEO' ? el.readyState >= 2 && el.videoWidth > 0 : el.complete && el.naturalWidth > 0;

  function drawMedia(g, it, el, W, H) {
    if (!ready(el)) return;
    const [nw, nh] = mediaSize(el);
    const vw = it.view || { zoom: 1, x: 0, y: 0 }, quarter = it.rotate === 90 || it.rotate === 270;
    const mw = quarter ? H : W, mh = quarter ? W : H;   // the element's box, as in projector.js
    g.save();
    g.translate(W / 2 + vw.x * W, H / 2 + vw.y * H);
    g.scale(vw.zoom, vw.zoom);
    g.rotate((it.rotate || 0) * Math.PI / 180);
    g.scale(it.flipH ? -1 : 1, it.flipV ? -1 : 1);
    // Shape and crop cut the element's box; then the picture is fitted into it
    g.beginPath();
    const c = it.crop || {}, l = -mw / 2 + (c.l || 0) * mw, t = -mh / 2 + (c.t || 0) * mh;
    const cw = mw * (1 - (c.l || 0) - (c.r || 0)), ch = mh * (1 - (c.t || 0) - (c.b || 0));
    if (it.shape === 'circle') g.arc(0, 0, Math.min(mw, mh) / 2, 0, Math.PI * 2);
    else if (it.shape === 'oval') g.ellipse(0, 0, mw / 2, mh / 2, 0, 0, Math.PI * 2);
    else if (it.shape === 'rounded' && g.roundRect) g.roundRect(l, t, Math.max(0, cw), Math.max(0, ch), { x: mw * 0.06, y: mh * 0.06 });
    else g.rect(l, t, Math.max(0, cw), Math.max(0, ch));
    g.clip();
    const f = [];
    if ((it.bright ?? 1) !== 1) f.push(`brightness(${it.bright})`);
    if ((it.contrast ?? 1) !== 1) f.push(`contrast(${it.contrast})`);
    if ((it.sat ?? 1) !== 1) f.push(`saturate(${it.sat})`);
    if (it.blur > 0) f.push(`blur(${(it.blur * H / 100).toFixed(2)}px)`);
    if (it.invert > 0) f.push(`invert(${it.invert})`);
    if (it.sepia > 0) f.push(`sepia(${it.sepia})`);
    if (it.hue) f.push(`hue-rotate(${it.hue}deg)`);
    if (f.length && 'filter' in g) g.filter = f.join(' ');
    let dw = mw, dh = mh;
    if (it.fit !== 'stretch') {
      const k = it.fit === 'fill' ? Math.max(mw / nw, mh / nh) : Math.min(mw / nw, mh / nh);
      dw = nw * k; dh = nh * k;
    }
    g.drawImage(el, -dw / 2, -dh / 2, dw, dh);
    g.restore();
  }

  /** Lines of text wrapped to maxW (pre-wrap: keeps line breaks and spaces). */
  function wrap(g, text, maxW) {
    const out = [];
    for (const para of String(text).split('\n')) {
      if (maxW == null) { out.push(para); continue; }
      const words = para.split(/(\s+)/);
      let line = '';
      for (const w of words) {
        if (!w) continue;
        const tryL = line + w;
        if (line && !/^\s+$/.test(w) && g.measureText(tryL).width > maxW) { out.push(line.replace(/\s+$/, '')); line = w; }
        else line = tryL;
        while (g.measureText(line).width > maxW && line.length > 1) {   // a word longer than the line
          let n = line.length; while (n > 1 && g.measureText(line.slice(0, n)).width > maxW) n--;
          out.push(line.slice(0, n)); line = line.slice(n);
        }
      }
      out.push(line);
    }
    return out;
  }

  function drawText(g, it, W, H) {
    if (it.bg) { g.fillStyle = it.bg; g.fillRect(0, 0, W, H); }
    const fs = (it.textSize || 0.08) * H, lh = fs * 1.15;
    g.font = `700 ${fs}px ${FONT}`;
    g.fillStyle = it.textColor || '#fff';
    g.textBaseline = 'middle';
    const align = it.align === 'left' || it.align === 'right' ? it.align : 'center';
    g.textAlign = align;
    const motion = it.motion && it.motion !== 'none' ? it.motion : null;
    const padX = W * 0.06, innerW = W - padX * 2;
    const xAt = align === 'left' ? padX : align === 'right' ? W - padX : W / 2;
    let k = 0;
    if (motion) { const dur = Math.max(0.5, it.time || 10); k = (it.t || 0) / dur; k = it.loop ? k % 1 : Math.min(k, 1); }
    if (motion === 'crawl') {
      const line = String(it.text || '').replace(/\n/g, ' '), tw = g.measureText(line).width;
      g.textAlign = 'left';
      g.fillText(line, W - (W + tw) * k, H / 2);
      return;
    }
    let text = String(it.text || '');
    if (motion === 'type') text = text.slice(0, Math.floor(text.length * Math.min(1, k * (it.loop ? 1.25 : 1))));
    const lines = wrap(g, text, innerW), th = lines.length * lh;
    let top;
    if (motion === 'roll') top = H - (H + th) * k;
    else top = (H - th) / 2;
    g.save(); g.beginPath(); g.rect(0, 0, W, H); g.clip();
    lines.forEach((ln, i) => g.fillText(ln, xAt, top + lh * (i + 0.5)));
    g.restore();
  }

  function drawSpot(g, it, W, H) {
    const s = it.spot || { x: 0.5, y: 0.5, size: 0.3 };
    const r = Math.max(0.001, s.size) * H, inner = r * (1 - Math.max(0, Math.min(1, it.soft || 0)) * 0.9);
    const gr = g.createRadialGradient(s.x * W, s.y * H, 0, s.x * W, s.y * H, r);
    gr.addColorStop(0, '#fff'); gr.addColorStop(Math.min(0.999, inner / r), '#fff'); gr.addColorStop(1, '#000');
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
  }

  function drawItem(dst, it, W, H) {
    if (!(it.opacity > 0.001)) return;
    if (!scratch) { scratch = document.createElement('canvas'); sctx = scratch.getContext('2d'); }
    if (scratch.width !== W || scratch.height !== H) { scratch.width = W; scratch.height = H; }
    const g = sctx;
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.filter = 'none';
    g.clearRect(0, 0, W, H);
    if (it.content === 'media' || it.content === 'camera') {
      const s = source(it);
      if (it.isMovie) syncVideo(s.el, it);
      drawMedia(g, it, s.el, W, H);
      if (it.tint && it.tintAmt > 0) { g.globalCompositeOperation = 'color'; g.globalAlpha = Math.min(1, it.tintAmt); g.fillStyle = it.tint; g.fillRect(0, 0, W, H); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; }
      if (it.vignette > 0) {
        // CSS "ellipse at center" reaches the corners: radii W/√2 and H/√2
        const gr = g.createRadialGradient(0, 0, 0, 0, 0, 1);
        gr.addColorStop(Math.max(0, (70 - it.vignette * 50) / 100), 'rgba(0,0,0,0)');
        gr.addColorStop(1, `rgba(0,0,0,${Math.min(1, it.vignette * 1.2).toFixed(2)})`);
        g.save(); g.translate(W / 2, H / 2); g.scale(W / Math.SQRT2, H / Math.SQRT2);
        g.fillStyle = gr; g.fillRect(-1, -1, 2, 2); g.restore();
      }
    } else if (it.content === 'text') drawText(g, it, W, H);
    else if (it.content === 'colour') { g.fillStyle = it.colour || '#000'; g.fillRect(0, 0, W, H); }
    else if (it.content === 'spot') drawSpot(g, it, W, H);
    dst.globalAlpha = Math.min(1, it.opacity);
    dst.drawImage(scratch, 0, 0);
    dst.globalAlpha = 1;
  }

  /** Draws every streamed box of one projector. st = what Projection would send its window. */
  function draw(o, st, force) {
    const t = performance.now();
    if (!force && t - (lastDraw.get(o.id) || 0) < 1000 / FPS - 3) return false;
    lastDraw.set(o.id, t);
    for (const s of srcs.values()) s.used = false;
    for (const bx of st.boxes || []) {
      if (!bx) continue;
      const c = comps.get(o.id + '|' + bx.surface.id); if (!c) continue;
      const g = c.ctx, W = c.w, H = c.h;
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      for (const it of bx.items || []) { try { drawItem(g, it, W, H); } catch (e) { console.warn('Stream: drawing', e); } }
      // Blackout and the box's brightness, as the dimming layer does in a projector window
      const dim = 1 - (1 - (st.blackout || 0)) * (bx.surface.brightness ?? 1);
      if (dim > 0.001) { g.fillStyle = `rgba(0,0,0,${Math.min(1, dim).toFixed(3)})`; g.fillRect(0, 0, W, H); }
      c.at = t;
    }
    for (const [iid, s] of srcs) if (!s.used) { drop(s); srcs.delete(iid); }
    return true;
  }

  /* Chrome slows timers in a hidden tab to once a second; a worker's timer keeps the stream
     going if the operator switches tabs (Projection.frameNow draws everything at once). */
  let ticker = null;
  function keepTicking(on) {
    if (on && !ticker) {
      try {
        const u = URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),' + Math.round(1000 / FPS) + ')'], { type: 'text/javascript' }));
        ticker = new Worker(u);
        ticker.onmessage = () => { if (document.hidden && typeof Projection !== 'undefined' && Projection.frameNow) Projection.frameNow(); };
      } catch (e) { ticker = null; }
    } else if (!on && ticker) { ticker.terminate(); ticker = null; }
  }

  return {
    FPS, sizeFor, setSize, comp, prune, draw, keepTicking,
    size: pid => sizes.get(pid) || [1280, 720],
    get count() { return comps.size; }
  };
})();
