/* Standby AV: the projector window (and the small previews inside the main page).
   The main page calls PJ.render(state) about 60 times a second:
     { output, boxes: [{ surface, items, grid }], blackout }
   Each box is drawn in its own layer and warped by its own corner pin, so one projector can
   put different pictures in different places. Masks of every box are drawn last, in output
   space, over everything. Movies are always muted here; their sound plays from the main page. */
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
    warp.append(content, dim, grid);
    stage.insertBefore(warp, masks);
    B = { warp, content, dim, grid, layers: new Map(), csig: '', gsig: '' };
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
      if (it.isMovie) { media.muted = true; media.playsInline = true; media.preload = 'auto'; }
      media.src = it.url;
      el.appendChild(media);
    }
    if (it.content === 'camera' && it.stream) {   // live video: the main page's camera stream, shown here
      media = document.createElement('video');
      media.muted = true; media.playsInline = true; media.autoplay = true;
      media.srcObject = it.stream;
      media.play().catch(() => { });
      el.appendChild(media);
    }
    let tint = null;
    if (media) { tint = document.createElement('i'); tint.className = 'tint'; el.appendChild(tint); }
    B.content.appendChild(el);
    L = { el, media, tint, key, sig: '', lsig: '' };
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
    const sig = [w, h, vw.zoom.toFixed(4), vw.x.toFixed(4), vw.y.toFixed(4), it.rotate, it.flipH, it.flipV, it.bright, it.contrast, it.sat, it.tint, it.tintAmt].join('|');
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
    m.filter = f.join(' ');
    if (L.tint) { L.tint.style.background = it.tint || 'transparent'; L.tint.style.opacity = it.tint ? it.tintAmt : 0; }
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
        const sig = JSON.stringify([it.content, it.fit, it.text, it.textSize, it.textColor, it.align, it.bg, it.colour, h]);
        if (sig !== L.sig) {
          L.sig = sig;
          L.el.className = 'item ' + (it.content === 'text' ? 'text' : '') + ' ' + (it.fit || '');
          if (it.content === 'text') {
            L.el.textContent = it.text || '';
            L.el.style.fontSize = (it.textSize * h) + 'px';
            L.el.style.color = it.textColor;
            L.el.style.background = it.bg || 'transparent';
            L.el.style.textAlign = it.align;
            L.el.style.justifyContent = it.align === 'left' ? 'flex-start' : it.align === 'right' ? 'flex-end' : 'center';
          } else if (it.content === 'colour') L.el.style.background = it.colour;
        }
        if (it.content === 'spot') L.el.style.background = spotCss(it.spot, it.soft, h);
        const v = L.media;
        if (v) look(L, it, w, h);
        if (v && it.isMovie) {
          if (Math.abs(v.playbackRate - it.rate) > 0.001) v.playbackRate = it.rate;
          if (it.pos != null && v.readyState >= 1 && Math.abs(v.currentTime - it.pos) > 0.25 && !v.seeking) v.currentTime = it.pos;
          if (it.playing && v.paused) v.play().catch(() => { });
          if (!it.playing && !v.paused) v.pause();
        }
      });
      for (const [iid, L] of B.layers) if (!seen.has(iid)) { if (L.media) { L.media.pause?.(); L.media.srcObject = null; L.media.removeAttribute('src'); } L.el.remove(); B.layers.delete(iid); }
      // Blackout and brightness dim the pictures but not the test grid
      const b = sf.brightness ?? 1;
      B.dim.style.opacity = (1 - (1 - st.blackout) * b).toFixed(3);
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
