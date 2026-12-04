/* Standby AV: the Projection mapping and Stage View windows.
   Surfaces, which projector each one uses, the four corners (corner pin), masks, the test
   grid and brightness. Changes show on the projector as you drag. */
'use strict';

const Mapping = (() => {
  let selId = null;
  let selHandle = null;      // { t: 'c', i } or { t: 'm', m, i }
  const dlg = $('#projDlg'), body = $('#projBody');
  const show = () => UI.show;
  const sfs = () => show().settings.surfaces;
  const cur = () => sfs().find(s => s.id === selId) || sfs()[0] || null;

  $('#projBtn').onclick = async () => {
    if (!sfs().length) { UI.snapshot(); sfs().push(Model.newSurface(1)); UI.changed(false); }
    selId = cur()?.id;
    render();
    dlg.showModal();
  };
  $('#openAllBtn').onclick = () => Projection.openAll();
  Projection.onChange(() => { if (dlg.open) renderSide(); });

  function render() {
    const sf = cur();
    body.innerHTML = `<div class="map"><div><div class="surfs" id="surfList"></div>
      <div style="display:flex;gap:6px;margin-top:8px"><button id="addSurf">+ Surface</button></div>
      ${Projection.supported ? (Projection.hasScreenAccess ? '' : '<p style="margin-top:12px">To use projectors, let Chrome see your screens.</p><button id="findScreens" class="on">Find projectors</button>')
        : '<p class="warn" style="margin-top:12px">This browser can’t place windows on projectors. Use Google Chrome.</p>'}
      <p class="muted" style="margin-top:12px;font-size:12.5px">Each surface is one projector. Plug the projectors in and set them to <b>extend</b> the screen (not mirror) first.</p></div>
      <div class="editor" id="editor"></div></div>`;
    renderSide();
    renderEditor();
    $('#addSurf').onclick = () => { UI.snapshot(); const s = Model.newSurface(sfs().length + 1); sfs().push(s); selId = s.id; UI.changed(false); render(); };
    const fb = $('#findScreens'); if (fb) fb.onclick = async () => { const d = await Projection.loadScreens(true); if (!d) toast('Chrome didn’t allow screen access. Click the icon in the address bar to allow it.', 5000); render(); };
  }

  function renderSide() {
    const box = $('#surfList'); if (!box) return;
    box.innerHTML = sfs().map(s => `<div class="surf ${s.id === cur()?.id ? 'sel' : ''}" data-id="${s.id}"><b>${esc(s.name)}</b><small>${esc(Projection.status(s))}</small></div>`).join('');
    box.onclick = e => { const r = e.target.closest('.surf'); if (r) { selId = r.dataset.id; selHandle = null; render(); } };
    const st = $('#sfStatus'); if (st && cur()) st.textContent = Projection.status(cur());
    const ob = $('#openBtn'); if (ob && cur()) ob.textContent = Projection.isOpen(cur().id) ? 'Close window' : 'Open window';
  }

  function renderEditor() {
    const sf = cur(), ed = $('#editor');
    if (!sf) { ed.innerHTML = '<p>No surfaces.</p>'; return; }
    const screens = Projection.screens().filter(s => !s.isPrimary);
    const opts = [['window', 'Test window (on this screen)']].concat(screens.map(s => [s.label, s.label + ` (${s.width}×${s.height})`]));
    if (sf.screen !== 'window' && !opts.some(o => o[0] === sf.screen)) opts.push([sf.screen, sf.screen + ' (not connected)']);
    const [ow, oh] = Projection.outputSize(sf);
    ed.innerHTML = `
      <div class="etools"><label>Name <input id="sfName" value="${esc(sf.name)}"></label>
        <label>Projector <select id="sfScreen">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === sf.screen ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <button id="openBtn" class="on">${Projection.isOpen(sf.id) ? 'Close window' : 'Open window'}</button></div>
      <div class="etools"><span class="muted" id="sfStatus">${esc(Projection.status(sf))}</span></div>
      <div class="etools"><label><input type="checkbox" id="sfGrid" ${Projection.gridOn(sf.id) ? 'checked' : ''}> Test grid on the projector</label>
        <label>Brightness <input type="range" id="sfBright" min="0" max="1" step="0.01" value="${sf.brightness}"><span class="val" id="sfBrightV">${Math.round(sf.brightness * 100)}%</span></label></div>
      <div class="canvas" id="canvas" style="aspect-ratio:${ow}/${oh}" tabindex="0"><iframe src="projector.html?preview" title="Preview"></iframe><svg id="handles"></svg></div>
      <div class="etools"><button id="resetC">Reset corners</button><button id="addMask">+ Mask</button><button id="delMask" ${selHandle?.t === 'm' ? '' : 'disabled'}>Delete mask</button>
        <span class="spacer"></span><button id="delSurf" class="danger">Delete surface</button></div>
      <p class="muted" style="font-size:12.5px">Drag the numbered corners so the grid sits on the set. Click a corner or a mask point, then use the arrow keys for 1-pixel moves (Shift for 10). Red shapes are masks: black shapes drawn over the picture.</p>
      <p class="warn" id="crossWarn" hidden>The corners are crossed, so the picture can’t be pinned. Move them back into a four-sided shape.</p>`;
    Projection.addPreview($('#canvas iframe'), sf.id, { grid: true });
    drawHandles();
    $('#sfName').onfocus = () => UI.snapshot();
    $('#sfName').oninput = e => { sf.name = e.target.value; UI.changed(false); renderSide(); };
    $('#sfScreen').onchange = e => { UI.snapshot(); sf.screen = e.target.value; Projection.close(sf.id); UI.changed(false); renderEditor(); renderSide(); };
    $('#openBtn').onclick = () => { if (Projection.isOpen(sf.id)) Projection.close(sf.id); else Projection.open(sf); renderSide(); };
    $('#sfGrid').onchange = e => Projection.setGrid(sf.id, e.target.checked);
    $('#sfBright').onpointerdown = () => UI.snapshot();
    $('#sfBright').oninput = e => { sf.brightness = +e.target.value; $('#sfBrightV').textContent = Math.round(sf.brightness * 100) + '%'; UI.changed(false); };
    $('#resetC').onclick = () => { UI.snapshot(); sf.corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; UI.changed(false); drawHandles(); };
    $('#addMask').onclick = () => {
      UI.snapshot();
      sf.masks.push({ id: uid(), name: 'Mask ' + (sf.masks.length + 1), points: [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]] });
      selHandle = { t: 'm', m: sf.masks.length - 1, i: 0 }; UI.changed(false); drawHandles(); $('#delMask').disabled = false;
    };
    $('#delMask').onclick = () => { if (selHandle?.t !== 'm') return; UI.snapshot(); sf.masks.splice(selHandle.m, 1); selHandle = null; UI.changed(false); renderEditor(); };
    $('#delSurf').onclick = async () => {
      if (!(await UI.confirmBox(`Delete “${sf.name}”? Video cues on it move to the first surface.`))) return;
      UI.snapshot(); Projection.close(sf.id);
      show().settings.surfaces = sfs().filter(s => s !== sf);
      for (const [c] of Model.walk(show().cues)) if (c.visual?.surface === sf.id) c.visual.surface = null;
      selId = null; UI.changed(true); render();
    };
    wireDrag(sf);
  }

  function drawHandles() {
    const sf = cur(), svg = $('#handles'), cv = $('#canvas'); if (!svg || !sf) return;
    const W = cv.clientWidth, H = cv.clientHeight;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const P = ([x, y]) => [x * W, y * H];
    let s = '';
    sf.masks.forEach((m, mi) => {
      s += `<polygon points="${m.points.map(p => P(p).join(',')).join(' ')}" fill="#E2555533" stroke="#E25555" stroke-width="1.5" stroke-dasharray="5 4"/>`;
      m.points.forEach((p, i) => { const [x, y] = P(p); const on = selHandle?.t === 'm' && selHandle.m === mi && selHandle.i === i; s += `<g class="handle ${on ? 'sel' : ''}" data-t="m" data-m="${mi}" data-i="${i}"><circle cx="${x}" cy="${y}" r="7" fill="#E25555"/></g>`; });
    });
    s += `<polygon points="${sf.corners.map(p => P(p).join(',')).join(' ')}" fill="none" stroke="#FFB020" stroke-width="1.5"/>`;
    sf.corners.forEach((p, i) => {
      const [x, y] = P(p); const on = selHandle?.t === 'c' && selHandle.i === i;
      s += `<g class="handle ${on ? 'sel' : ''}" data-t="c" data-i="${i}"><circle cx="${x}" cy="${y}" r="13" fill="#FFB020"/><text x="${x}" y="${y + 5}" text-anchor="middle" font-size="14" font-weight="800" fill="#1C1D20" font-family="system-ui,sans-serif" pointer-events="none">${i + 1}</text></g>`;
    });
    svg.innerHTML = s;
    $('#crossWarn').hidden = Warp.usable(sf.corners.map(([x, y]) => [x * W, y * H]));
  }

  function point(sf, h) { return h.t === 'c' ? sf.corners[h.i] : sf.masks[h.m]?.points[h.i]; }

  function wireDrag(sf) {
    const cv = $('#canvas'), svg = $('#handles');
    let drag = null;
    svg.onpointerdown = e => {
      const g = e.target.closest('.handle'); if (!g) return;
      const h = g.dataset.t === 'c' ? { t: 'c', i: +g.dataset.i } : { t: 'm', m: +g.dataset.m, i: +g.dataset.i };
      selHandle = h; UI.snapshot();
      const p = point(sf, h);
      // Relative drag: the point moves with the pointer from where it was, it doesn't jump.
      drag = { h, x0: e.clientX, y0: e.clientY, px: p[0], py: p[1] };
      svg.setPointerCapture(e.pointerId);
      $('#delMask').disabled = h.t !== 'm';
      cv.focus();
      drawHandles();
    };
    svg.onpointermove = e => {
      if (!drag) return;
      const W = cv.clientWidth, H = cv.clientHeight, p = point(sf, drag.h);
      p[0] = clamp(drag.px + (e.clientX - drag.x0) / W, 0, 1);
      p[1] = clamp(drag.py + (e.clientY - drag.y0) / H, 0, 1);
      drawHandles();
    };
    svg.onpointerup = svg.onpointercancel = () => { if (drag) { drag = null; UI.changed(false); } };
    cv.onkeydown = e => {
      if (!selHandle || !e.key.startsWith('Arrow')) return;
      e.preventDefault(); e.stopPropagation();
      const [ow, oh] = Projection.outputSize(sf), step = e.shiftKey ? 10 : 1, p = point(sf, selHandle); if (!p) return;
      if (!e.repeat) UI.snapshot();
      if (e.key === 'ArrowLeft') p[0] = clamp(p[0] - step / ow, 0, 1);
      if (e.key === 'ArrowRight') p[0] = clamp(p[0] + step / ow, 0, 1);
      if (e.key === 'ArrowUp') p[1] = clamp(p[1] - step / oh, 0, 1);
      if (e.key === 'ArrowDown') p[1] = clamp(p[1] + step / oh, 0, 1);
      drawHandles(); UI.changed(false);
    };
    new ResizeObserver(drawHandles).observe(cv);
  }

  /* Stage View: every surface, flat */
  $('#stageBtn').onclick = () => {
    const list = sfs();
    $('#stageBody').innerHTML = list.length ? list.map(s => `<div><b>${esc(s.name)}</b><div class="pv"><iframe src="projector.html?preview&flat" data-id="${s.id}" title="${esc(s.name)}"></iframe></div></div>`).join('')
      : '<p>No surfaces yet. Add one in Projection.</p>';
    $$('#stageBody iframe').forEach(f => Projection.addPreview(f, f.dataset.id, { flat: true }));
    $('#stageDlg').showModal();
  };
  $('#stageDlg').addEventListener('close', () => { $('#stageBody').innerHTML = ''; });
  dlg.addEventListener('close', () => { body.innerHTML = ''; UI.render(); });

  return { render };
})();
