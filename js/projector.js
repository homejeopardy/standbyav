/* Standby AV: the projector window (and the small previews inside the main page).
   The main page calls PJ.render(state) about 60 times a second with everything that should
   be on this surface. This file only draws: it keeps one layer per picture, warps the whole
   surface with the corner pin, and draws masks on top. Movies are always muted here; their
   sound plays from the main page. */
'use strict';
(() => {
  const qs = new URLSearchParams(location.search);
  const preview = qs.has('preview'), flat = qs.has('flat');
  if (preview) document.body.classList.add('preview');
  const stage = document.getElementById('stage'), warp = document.getElementById('warp'), content = document.getElementById('content');
  const dim = document.getElementById('dim'), masks = document.getElementById('masks'), hint = document.getElementById('hint');
  let grid = document.getElementById('grid');
  const layers = new Map();   // iid -> { el, media, key }
  let last = { w: 0, h: 0, corners: '', masks: '', grid: '' };

  function full() {
    if (document.fullscreenElement) return;
    document.documentElement.requestFullscreen?.().catch(() => { });
  }
  if (!preview) {
    hint.addEventListener('click', full);
    addEventListener('keydown', full);
    document.addEventListener('fullscreenchange', () => { hint.hidden = !!document.fullscreenElement; });
  }

  function layerFor(it) {
    const key = it.content + '|' + (it.url || '') + '|' + (it.isMovie ? 1 : 0);
    let L = layers.get(it.iid);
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
    content.appendChild(el);
    L = { el, media, key, sig: '' };
    layers.set(it.iid, L);
    return L;
  }

  function spotCss(s, soft) {
    const r = Math.max(0.001, s.size) * 100, inner = r * (1 - clampN(soft, 0, 1) * 0.9);
    return `radial-gradient(circle at ${s.x * 100}% ${s.y * 100}%, #fff 0, #fff ${inner}vmin, #000 ${r}vmin)`;
  }
  const clampN = (v, a, b) => Math.max(a, Math.min(b, v));

  function drawGrid(w, h, name, show) {
    const sig = [w, h, name, show].join('|');
    if (sig === last.grid) return;
    last.grid = sig;
    if (!show) { grid.innerHTML = ''; return; }
    const cols = 16, rows = Math.max(1, Math.round(cols * h / w));
    let s = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect width="${w}" height="${h}" fill="#0b0b0b"/>`;
    s += '<g stroke="#9aa0a6" stroke-width="1">';
    for (let i = 1; i < cols; i++) s += `<line x1="${i * w / cols}" y1="0" x2="${i * w / cols}" y2="${h}"/>`;
    for (let i = 1; i < rows; i++) s += `<line x1="0" y1="${i * h / rows}" x2="${w}" y2="${i * h / rows}"/>`;
    s += `</g><g stroke="#FFB020" stroke-width="${Math.max(2, w / 400)}" fill="none"><rect x="1" y="1" width="${w - 2}" height="${h - 2}"/>`;
    s += `<line x1="0" y1="0" x2="${w}" y2="${h}"/><line x1="${w}" y1="0" x2="0" y2="${h}"/><circle cx="${w / 2}" cy="${h / 2}" r="${h * 0.3}"/></g>`;
    const fs = Math.max(12, h / 14), pad = fs * 0.9;
    const lab = (x, y, t, a) => `<text x="${x}" y="${y}" fill="#FFB020" font-family="system-ui,sans-serif" font-weight="800" font-size="${fs}" text-anchor="${a}">${t}</text>`;
    s += lab(pad, pad + fs * 0.7, '1', 'start') + lab(w - pad, pad + fs * 0.7, '2', 'end') + lab(w - pad, h - pad, '3', 'end') + lab(pad, h - pad, '4', 'start');
    s += `<text x="${w / 2}" y="${h / 2 + fs * 0.35}" fill="#fff" font-family="system-ui,sans-serif" font-weight="700" font-size="${fs}" text-anchor="middle">${escapeXml(name || '')}</text>`;
    if (!preview) s += `<text x="${w / 2}" y="${h / 2 + fs * 1.5}" fill="#9aa0a6" font-family="system-ui,sans-serif" font-size="${fs * 0.55}" text-anchor="middle">${w} × ${h}</text>`;
    s += '</svg>';
    grid.outerHTML = s.replace('<svg ', '<svg id="grid" ');
    grid = document.getElementById('grid');
  }
  const escapeXml = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function render(st) {
    const w = stage.clientWidth || innerWidth, h = stage.clientHeight || innerHeight;
    const sf = st.surface || {};
    if (sf.screen === 'window' && !preview) hint.hidden = true;
    // Warp
    const corners = flat ? [[0, 0], [1, 0], [1, 1], [0, 1]] : (sf.corners || [[0, 0], [1, 0], [1, 1], [0, 1]]);
    const csig = w + 'x' + h + JSON.stringify(corners);
    if (csig !== last.corners) {
      last.corners = csig;
      warp.style.width = w + 'px'; warp.style.height = h + 'px';
      const q = corners.map(([x, y]) => [x * w, y * h]);
      warp.style.transform = Warp.usable(q) ? Warp.css(w, h, q) : 'none';
    }
    // Masks (in output space, after the warp)
    const msig = w + 'x' + h + (flat ? '' : JSON.stringify(sf.masks || []));
    if (msig !== last.masks) {
      last.masks = msig;
      masks.setAttribute('viewBox', `0 0 ${w} ${h}`);
      masks.innerHTML = flat ? '' : (sf.masks || []).map(m => `<polygon fill="#000" points="${m.points.map(([x, y]) => x * w + ',' + y * h).join(' ')}"/>`).join('');
    }
    // Pictures
    const seen = new Set();
    (st.items || []).forEach((it, z) => {
      seen.add(it.iid);
      const L = layerFor(it);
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
        } else if (it.content === 'colour') {
          L.el.style.background = it.colour;
        } else if (it.content === 'media') {
          L.el.style.background = it.bg || 'transparent';
        }
      }
      if (it.content === 'spot') L.el.style.background = spotCss(it.spot, it.soft);
      const v = L.media;
      if (v && it.isMovie) {
        if (it.pos != null && v.readyState >= 1 && Math.abs(v.currentTime - it.pos) > 0.25 && !v.seeking) v.currentTime = it.pos;
        if (it.playing && v.paused) v.play().catch(() => { });
        if (!it.playing && !v.paused) v.pause();
      }
    });
    for (const [iid, L] of layers) if (!seen.has(iid)) { if (L.media) { L.media.pause?.(); L.media.removeAttribute('src'); } L.el.remove(); layers.delete(iid); }
    // Blackout and brightness: dim everything except the test grid
    const b = sf.brightness ?? 1;
    dim.style.opacity = (1 - (1 - st.blackout) * b).toFixed(3);
    drawGrid(w, h, sf.name, !!st.grid);
  }

  window.PJ = { render, ready: true };
  if (window.opener && !preview) document.title = 'Projector';
})();
