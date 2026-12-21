/* Standby AV: the projector window (and the small previews inside the main page).
   The main page calls PJ.render(state) about 60 times a second:
     { output, boxes: [{ surface, items, grid }], blackout }
   Each box is drawn in its own layer and warped by its own corner pin, so one projector can
   put different pictures in different places. Masks of every box are drawn last, in output
   space, over everything. Movies are always muted here; their sound plays from the main page.
   On a wireless screen (projector.html?room=…&p=…), js/wireless-screen.js calls PJ.render instead. */
'use strict';
(() => {
  const qs = new URLSearchParams(location.search);
  const preview = qs.has('preview'), flat = qs.has('flat');
  if (preview) document.body.classList.add('preview');
  const stage = document.getElementById('stage'), masks = document.getElementById('masks'), hint = document.getElementById('hint');
  const boxes = new Map();   // surface id -> box layers
  let maskSig = '';
  const FULL = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
  const escapeXml = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function full() { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => { }); }
  if (!preview) {
    hint.addEventListener('click', full);
    addEventListener('keydown', full);
    document.addEventListener('fullscreenchange', () => { hint.hidden = !!document.fullscreenElement; });
  }

  function boxFor(id) {
    let B = boxes.get(id);
    if (B) return B;
    const warp = document.createElement('div'); warp.className = 'warp';
    const content = document.createElement('div'); content.className = 'content';
    const dim = document.createElement('div'); dim.className = 'dim';
    const grid = document.createElement('div'); grid.className = 'grid';
    const edge = document.createElement('div'); edge.className = 'edge';
    warp.append(content, dim, edge, grid);
    stage.insertBefore(warp, masks);
    B = { warp, content, dim, edge, grid, layers: new Map(), csig: '', gsig: '', esig: '' };
    boxes.set(id, B);
    return B;
  }

  function layerFor(B, it) {
    const key = it.content + '|' + (it.url || '') + '|' + (it.isMovie ? 1 : 0) + '|' + (it.stream ? it.stream.id : '');
    let L = B.layers.get(it.iid);
    if (L && L.key === key) return L;
    if (L) L.el.remove();
    const el = document.createElement('div');
    el.className = 'item';
    let media = null;
    if (it.content === 'media' && it.url) {
      media = document.createElement(it.isMovie ? 'video' : 'img');
      if (it.isMovie) { media.muted = true; media.playsInline = true; media.preload = 'auto'; media.setAttribute('playsinline', ''); media.setAttribute('muted', ''); }
      media.addEventListener('error', () => window.PJ_MEDIAERR?.(it, media.error));
      media.src = it.url;
      el.appendChild(media);
    }
    if (it.content === 'camera' && it.stream) {   // live video: the main page's camera stream, shown here
      media = document.createElement('video');
      media.muted = true; media.playsInline = true; media.autoplay = true;
      media.srcObject = it.stream;
      media.play().then(() => window.PJ_PLAYED?.(), e => window.PJ_PLAYFAIL?.(e));
      el.appendChild(media);
    }
    let tint = null, vig = null;
    if (media) { tint = document.createElement('i'); tint.className = 'tint'; vig = document.createElement('i'); vig.className = 'vig'; el.append(tint, vig); }
    B.content.appendChild(el);
    L = { el, media, tint, vig, key, sig: '', lsig: '' };
    B.layers.set(it.iid, L);
    return L;
  }

  function spotCss(s, soft, h) {
    const r = Math.max(0.001, s.size) * h, inner = r * (1 - clampN(soft, 0, 1) * 0.9);
    return `radial-gradient(circle at ${s.x * 100}% ${s.y * 100}%, #fff 0, #fff ${inner}px, #000 ${r}px)`;
  }

  function drawGrid(B, w, h, name, show) {
    const sig = [w, h, name, show].join('|');
    if (sig === B.gsig) return;
    B.gsig = sig;
    if (!show) { B.grid.innerHTML = ''; return; }
    const cols = 16, rows = Math.max(1, Math.round(cols * h / w));
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"><rect width="${w}" height="${h}" fill="#0b0b0b"/><g stroke="#9aa0a6" stroke-width="1">`;
    for (let i = 1; i < cols; i++) s += `<line x1="${i * w / cols}" y1="0" x2="${i * w / cols}" y2="${h}"/>`;
    for (let i = 1; i < rows; i++) s += `<line x1="0" y1="${i * h / rows}" x2="${w}" y2="${i * h / rows}"/>`;
    s += `</g><g stroke="#FFB020" stroke-width="${Math.max(2, w / 400)}" fill="none"><rect x="1" y="1" width="${w - 2}" height="${h - 2}"/>`;
    s += `<line x1="0" y1="0" x2="${w}" y2="${h}"/><line x1="${w}" y1="0" x2="0" y2="${h}"/><circle cx="${w / 2}" cy="${h / 2}" r="${h * 0.3}"/></g>`;
    const fs = Math.max(12, h / 14), pad = fs * 0.9;
    const lab = (x, y, t, a) => `<text x="${x}" y="${y}" fill="#FFB020" font-family="system-ui,sans-serif" font-weight="800" font-size="${fs}" text-anchor="${a}">${t}</text>`;
    s += lab(pad, pad + fs * 0.7, '1', 'start') + lab(w - pad, pad + fs * 0.7, '2', 'end') + lab(w - pad, h - pad, '3', 'end') + lab(pad, h - pad, '4', 'start');
    s += `<text x="${w / 2}" y="${h / 2 + fs * 0.35}" fill="#fff" font-family="system-ui,sans-serif" font-weight="700" font-size="${fs}" text-anchor="middle">${escapeXml(name || '')}</text>`;
    if (!preview) s += `<text x="${w / 2}" y="${h / 2 + fs * 1.5}" fill="#9aa0a6" font-family="system-ui,sans-serif" font-size="${fs * 0.55}" text-anchor="middle">${w} × ${h}</text>`;
    B.grid.innerHTML = s + '</svg>';
  }

  /* Zoom, position, rotation, flips and colour of a picture inside its box. The picture is
     sized to the box (swapped for a quarter turn), so Fit and Fill still work when rotated. */
  function look(L, it, w, h) {
    const vw = it.view || { zoom: 1, x: 0, y: 0 };
    const sig = [w, h, vw.zoom.toFixed(4), vw.x.toFixed(4), vw.y.toFixed(4), it.rotate, it.flipH, it.flipV, it.bright, it.contrast, it.sat, it.tint, it.tintAmt,
      it.blur, it.invert, it.sepia, it.hue, it.shape, it.vignette, JSON.stringify(it.crop)].join('|');
    if (sig === L.lsig) return;
    L.lsig = sig;
    const m = L.media.style, quarter = it.rotate === 90 || it.rotate === 270;
    m.position = 'absolute'; m.left = '50%'; m.top = '50%';
    m.width = (quarter ? h : w) + 'px'; m.height = (quarter ? w : h) + 'px';
    m.transform = `translate(-50%,-50%) translate(${vw.x * w}px,${vw.y * h}px) scale(${vw.zoom}) rotate(${it.rotate}deg) scale(${it.flipH ? -1 : 1},${it.flipV ? -1 : 1})`;
    const f = [];
    if (it.bright !== 1) f.push(`brightness(${it.bright})`);
    if (it.contrast !== 1) f.push(`contrast(${it.contrast})`);
    if (it.sat !== 1) f.push(`saturate(${it.sat})`);
    if (it.blur > 0) f.push(`blur(${(it.blur * h / 100).toFixed(2)}px)`);
    if (it.invert > 0) f.push(`invert(${it.invert})`);
    if (it.sepia > 0) f.push(`sepia(${it.sepia})`);
    if (it.hue) f.push(`hue-rotate(${it.hue}deg)`);
    m.filter = f.join(' ');
    // Shape and crop: cut the picture to a circle, oval, rounded box, or trim its edges
    const c = it.crop || {}, pc = v => ((v || 0) * 100).toFixed(2) + '%';
    const ins = `inset(${pc(c.t)} ${pc(c.r)} ${pc(c.b)} ${pc(c.l)}`;
    m.clipPath = it.shape === 'circle' ? 'circle(closest-side)' : it.shape === 'oval' ? 'ellipse(closest-side farthest-side)'
      : it.shape === 'rounded' ? ins + ' round 6%)' : (c.t || c.r || c.b || c.l) ? ins + ')' : '';
    if (L.vig) L.vig.style.background = it.vignette > 0 ? `radial-gradient(ellipse at center, transparent ${Math.round(70 - it.vignette * 50)}%, rgba(0,0,0,${Math.min(1, it.vignette * 1.2).toFixed(2)}) 100%)` : 'none';
    if (L.tint) { L.tint.style.background = it.tint || 'transparent'; L.tint.style.opacity = it.tint ? it.tintAmt : 0; }
  }

  /* Moving text: rolls up like credits, crawls across like a news ticker, or types itself out.
     it.t is seconds since the cue started (it stops while paused); it.time is one pass. */
  function moveText(L, it, w, h) {
    const dur = Math.max(0.5, it.time || 10);
    let k = it.t / dur;
    if (it.loop) k = k % 1; else k = Math.min(k, 1);
    const tx = L.tx;
    if (it.motion === 'roll') { const th = tx.offsetHeight; tx.style.transform = `translateY(${(h - (h + th) * k).toFixed(1)}px)`; }
    else if (it.motion === 'crawl') { const tw = tx.offsetWidth; tx.style.transform = `translate(${(w - (w + tw) * k).toFixed(1)}px,-50%)`; }
    else if (it.motion === 'type') {
      const all = it.text || '', n = Math.floor(all.length * Math.min(1, k * (it.loop ? 1.25 : 1)));
      const shown = all.slice(0, n);
      if (tx.textContent !== shown) tx.textContent = shown;
      tx.style.top = '50%'; tx.style.transform = 'translateY(-50%)';
    }
  }

  /* Soft edges, where two projectors overlap: each side of the box fades to black over the
     overlap, on a curve that makes the two pictures add up to an even brightness. */
  function edges(B, sf) {
    const e = sf.blend || {};
    const sig = JSON.stringify([e.l, e.r, e.t, e.b, e.curve]);
    if (sig === B.esig) return;
    B.esig = sig;
    const g = e.curve || 2.2, layers = [];
    const ramp = (dir, wdt) => {
      if (!(wdt > 0)) return;
      const stops = [];
      for (let i = 0; i <= 10; i++) { const x = i / 10; stops.push(`rgba(0,0,0,${(1 - Math.pow(x, 1 / g)).toFixed(3)}) ${(x * wdt * 100).toFixed(2)}%`); }
      layers.push(`linear-gradient(${dir}, ${stops.join(', ')}, transparent ${(wdt * 100).toFixed(2)}%)`);
    };
    ramp('to right', e.l); ramp('to left', e.r); ramp('to bottom', e.t); ramp('to top', e.b);
    B.edge.style.background = layers.join(', ') || 'none';
  }

  function render(st) {
    const w = stage.clientWidth || innerWidth, h = stage.clientHeight || innerHeight;
    if (st.output?.screen === 'window' && !preview) hint.hidden = true;
    const seenBoxes = new Set();
    (st.boxes || []).forEach((bx, bi) => {
      if (!bx) return;
      const sf = bx.surface;
      seenBoxes.add(sf.id);
      const B = boxFor(sf.id);
      B.warp.style.zIndex = bi + 1;
      // Corner pin
      const corners = flat ? FULL : (sf.corners || FULL);
      const csig = w + 'x' + h + JSON.stringify(corners);
      if (csig !== B.csig) {
        B.csig = csig;
        B.warp.style.width = w + 'px'; B.warp.style.height = h + 'px';
        const q = corners.map(([x, y]) => [x * w, y * h]);
        B.warp.style.transform = Warp.usable(q) ? Warp.css(w, h, q) : 'none';
      }
      // Pictures in this box
      const seen = new Set();
      (bx.items || []).forEach((it, z) => {
        seen.add(it.iid);
        const L = layerFor(B, it);
        L.el.style.zIndex = z + 1;
        L.el.style.opacity = it.opacity.toFixed(3);
        const moving = it.content === 'text' && it.motion && it.motion !== 'none';
        const sig = JSON.stringify([it.content, it.fit, it.text, it.textSize, it.textColor, it.align, it.bg, it.colour, h, it.motion]);
        if (sig !== L.sig) {
          L.sig = sig;
          L.el.className = 'item ' + (it.content === 'text' ? 'text' : '') + ' ' + (it.fit || '') + (moving ? ' moving ' + it.motion : '');
          if (it.content === 'text') {
            if (moving) { L.el.innerHTML = ''; L.tx = document.createElement('span'); L.tx.className = 'tx'; L.el.appendChild(L.tx); L.tx.textContent = it.motion === 'type' ? '' : it.text || ''; }
            else { L.tx = null; L.el.textContent = it.text || ''; }
            L.el.style.fontSize = (it.textSize * h) + 'px';
            L.el.style.color = it.textColor;
            L.el.style.background = it.bg || 'transparent';
            L.el.style.textAlign = it.align;
            L.el.style.justifyContent = it.align === 'left' ? 'flex-start' : it.align === 'right' ? 'flex-end' : 'center';
          } else if (it.content === 'colour') L.el.style.background = it.colour;
        }
        if (it.content === 'spot') L.el.style.background = spotCss(it.spot, it.soft, h);
        if (moving && L.tx) moveText(L, it, w, h);
        const v = L.media;
        if (v) look(L, it, w, h);
        // A live video (camera, or a wireless live stream) the browser paused: start it again, at most every 2 s
        if (v && it.content === 'camera' && v.paused && v.srcObject && performance.now() - (L.tryAt || 0) > 2000) {
          L.tryAt = performance.now(); v.play().then(() => window.PJ_PLAYED?.(), e => window.PJ_PLAYFAIL?.(e));
        }
        if (v && it.isMovie) {
          // In step with the main computer. Wireless screens (PJ_SMOOTH) nudge the speed for small
          // differences, so a slow seek on a phone can't keep them jumping; big ones still jump.
          let adj = 1;
          if (it.pos != null && v.readyState >= 1 && !v.seeking) {
            const d = it.pos - v.currentTime;
            if (window.PJ_SMOOTH && it.playing && !v.paused) {
              if (Math.abs(d) > 0.6) v.currentTime = it.pos + 0.1;
              else if (Math.abs(d) > 0.025) adj = 1 + clampN(d * 0.8, -0.12, 0.12);
            } else if (Math.abs(d) > (window.PJ_SMOOTH && !it.playing ? 0.04 : 0.25)) v.currentTime = it.pos;
          }
          const want = it.rate * adj;
          if (Math.abs(v.playbackRate - want) > 0.001) v.playbackRate = want;
          if (it.playing && v.paused) v.play().then(() => window.PJ_PLAYED?.(), e => window.PJ_PLAYFAIL?.(e));
          if (!it.playing && !v.paused) v.pause();
        }
      });
      for (const [iid, L] of B.layers) if (!seen.has(iid)) { if (L.media) { L.media.pause?.(); L.media.srcObject = null; L.media.removeAttribute('src'); } L.el.remove(); B.layers.delete(iid); }
      // Blackout and brightness dim the pictures but not the test grid
      const b = sf.brightness ?? 1;
      B.dim.style.opacity = (1 - (1 - st.blackout) * b).toFixed(3);
      edges(B, sf);
      drawGrid(B, w, h, sf.name, !!bx.grid);
    });
    for (const [id, B] of boxes) if (!seenBoxes.has(id)) {
      for (const L of B.layers.values()) if (L.media) { L.media.pause?.(); L.media.removeAttribute('src'); }
      B.warp.remove(); boxes.delete(id);
    }
    // Masks of every box, in output space
    const all = flat ? [] : (st.boxes || []).flatMap(bx => (bx && bx.surface.masks) || []);
    const msig = w + 'x' + h + JSON.stringify(all.map(m => m.points));
    if (msig !== maskSig) {
      maskSig = msig;
      masks.setAttribute('viewBox', `0 0 ${w} ${h}`);
      masks.innerHTML = all.map(m => `<polygon fill="#000" points="${m.points.map(([x, y]) => x * w + ',' + y * h).join(' ')}"/>`).join('');
    }
  }

  window.PJ = { render, ready: true };
})();
