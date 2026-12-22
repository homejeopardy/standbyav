/* Standby AV: the Projection mapping and Stage View windows.
   Projectors (outputs) and the boxes on each: which screen a projector uses, and for every
   box its four corners (corner pin), masks, test grid and brightness. Changes show on the
   projector as you drag. */
'use strict';

const Mapping = (() => {
  let selId = null;          // selected box
  let selHandle = null;      // { t: 'c', i } or { t: 'm', m, i }
  const dlg = $('#projDlg'), body = $('#projBody');
  const show = () => UI.show;
  const st = () => show().settings;
  const box = () => st().surfaces.find(s => s.id === selId) || st().surfaces[0] || null;
  const outOf = sf => st().outputs.find(o => o.id === sf?.output) || null;

  function ensure() {
    if (!st().outputs.length) st().outputs.push(Model.newOutput(1));
    if (!st().surfaces.length) st().surfaces.push(Model.newSurface(1, st().outputs[0].id, true));
  }

  $('#projBtn').onclick = () => {
    if (!st().outputs.length || !st().surfaces.length) { UI.snapshot(); ensure(); UI.changed(false); }
    selId = box()?.id;
    render();
    dlg.showModal();
  };
  $('#openAllBtn').onclick = () => Projection.openAll();
  Projection.onChange(() => { if (dlg.open) renderSide(); });
  // A wireless screen's size is the projector's size: the editor takes its shape when one connects
  Wireless.onChange(() => {
    if (!dlg.open) return;
    renderSide();
    const sf = box(), o = outOf(sf), cv = $('#canvas');
    if (!o || o.screen !== 'wireless' || !cv) return;
    const [w, h] = Projection.outputSize(o), ar = `${w} / ${h}`;
    if (cv.style.aspectRatio !== ar) { cv.style.aspectRatio = ar; drawHandles(); }
  });

  function addBox(outputId) {
    UI.snapshot();
    const on = Projection.boxesOn(outputId);
    const n = st().surfaces.filter(s => s.output === outputId).length + 1;
    const s = Model.newSurface(n, outputId, on.length === 0);
    st().surfaces.push(s); selId = s.id; selHandle = null;
    UI.changed(false); render();
  }

  function render() {
    body.innerHTML = `<div class="map"><div><div class="surfs" id="surfList"></div>
      <div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap"><button id="addOut">+ Projector</button></div>
      ${Projection.supported ? (Projection.hasScreenAccess ? '' : '<p style="margin-top:12px">To use projectors, let Chrome see your screens.</p><button id="findScreens" class="on">Find projectors</button>')
        : '<p class="warn" style="margin-top:12px">This browser can’t place windows on projectors. Use Google Chrome.</p>'}
      <p class="muted" style="margin-top:12px;font-size:12.5px">A <b>projector</b> is one window on one screen, or a <b>wireless</b> screen: a phone, tablet or another computer that opens a link. A <b>box</b> is an area of its picture with its own corners, so one projector can show different things in different places. Video cues choose a box.</p></div>
      <div class="editor" id="editor"></div></div>`;
    renderSide();
    renderEditor();
    $('#addOut').onclick = () => {
      UI.snapshot();
      const o = Model.newOutput(st().outputs.length + 1); st().outputs.push(o);
      const s = Model.newSurface(1, o.id, true); st().surfaces.push(s);
      selId = s.id; selHandle = null; UI.changed(false); render();
    };
    const fb = $('#findScreens');
    if (fb) fb.onclick = async () => { const d = await Projection.loadScreens(true); if (!d) toast('Chrome didn’t allow screen access. Click the icon in the address bar to allow it.', 5000); render(); };
  }

  function renderSide() {
    const list = $('#surfList'); if (!list) return;
    const cur = box();
    list.innerHTML = st().outputs.map(o => `
      <div style="margin-top:6px"><div style="display:flex;align-items:center;gap:6px"><b style="flex:1">${esc(o.name)}</b><button data-addbox="${o.id}" title="Add a box on this projector">+ Box</button></div>
      <small class="muted" style="font-size:12px">${esc(Projection.status(o))}</small></div>
      ${Projection.boxesOn(o.id).map(s => `<div class="surf ${s.id === cur?.id ? 'sel' : ''}" data-id="${s.id}"><b>${esc(s.name)}</b><small>${s.masks.length ? s.masks.length + ' mask' + (s.masks.length > 1 ? 's' : '') : 'No masks'}</small></div>`).join('')}`).join('');
    list.onclick = e => {
      const ab = e.target.closest('[data-addbox]'); if (ab) return addBox(ab.dataset.addbox);
      const r = e.target.closest('.surf'); if (r) { selId = r.dataset.id; selHandle = null; render(); }
    };
    const o = outOf(cur);
    const s1 = $('#outStatus2'); if (s1 && o) s1.textContent = Projection.status(o);
    const ob = $('#openBtn'); if (ob && o) ob.textContent = Projection.isOpen(o.id) ? 'Close window' : 'Open window';
  }

  function renderEditor() {
    const sf = box(), ed = $('#editor');
    const o = outOf(sf);
    if (!sf || !o) { ed.innerHTML = '<p>No boxes.</p>'; return; }
    const screens = Projection.screens().filter(s => !s.isPrimary);
    const opts = [['window', 'Test window (on this screen)']].concat(screens.map(s => [s.label, s.label + ` (${s.width}×${s.height})`]));
    opts.push(['wireless', 'Wireless (phone, tablet or another computer)']);
    if (!opts.some(x => x[0] === o.screen)) opts.push([o.screen, o.screen + ' (not connected)']);
    const wl = o.screen === 'wireless';
    const [ow, oh] = Projection.outputSize(o);
    const others = Projection.boxesOn(o.id).length - 1;
    ed.innerHTML = `
      <div class="etools"><label>Projector <input id="outName" value="${esc(o.name)}" style="width:140px"></label>
        <label>Screen <select id="outScreen">${opts.map(([v, l]) => `<option value="${esc(v)}" ${v === o.screen ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <button id="openBtn" class="on" ${wl ? 'hidden' : ''}>${Projection.isOpen(o.id) ? 'Close window' : 'Open window'}</button>
        <span class="muted" id="outStatus2">${esc(Projection.status(o))}</span></div>
      ${wl ? Wireless.linkHtml(o) : ''}
      <div class="etools" style="border-top:1px solid var(--line);padding-top:10px"><label>Box <input id="sfName" value="${esc(sf.name)}" style="width:140px"></label>
        <label><input type="checkbox" id="sfGrid" ${Projection.gridOn(sf.id) ? 'checked' : ''}> Test grid on the projector</label>
        <label>Brightness <input type="range" id="sfBright" min="0" max="1" step="0.01" value="${sf.brightness}"><span class="val" id="sfBrightV">${Math.round(sf.brightness * 100)}%</span></label></div>
      <div class="etools soft"><b>Soft edges</b>${[['l', 'Left'], ['r', 'Right'], ['t', 'Top'], ['b', 'Bottom']].map(([k, l]) => `<label>${l} <input type="number" data-blend="${k}" min="0" max="50" step="0.5" value="${+((sf.blend?.[k] || 0) * 100).toFixed(1)}" style="width:62px">%</label>`).join('')}
        <label>Curve <input type="number" data-blend="curve" min="1" max="3.5" step="0.1" value="${sf.blend?.curve ?? 2.2}" style="width:62px"></label>
        <span class="muted">Where two projectors overlap, set each one’s side to the width of the overlap so the join looks even. Raise the curve if the join looks dark, lower it if bright.</span></div>
      <div class="canvas" id="canvas" style="aspect-ratio:${ow}/${oh}" tabindex="0"><iframe src="projector.html?preview" title="Preview"></iframe><svg id="handles"></svg></div>
      <div class="etools"><button id="resetC">Fill the screen</button><button id="addMask">+ Mask</button><button id="delMask" ${selHandle?.t === 'm' ? '' : 'disabled'}>Delete mask</button>
        <span class="spacer"></span><button id="delSurf" class="danger">Delete box</button><button id="delOut" class="danger">Delete projector</button></div>
      <p class="muted" style="font-size:12.5px">Drag the numbered corners of <b>${esc(sf.name)}</b> onto the part of the set it should cover.${others ? ' Dashed outlines are the other boxes on this projector: click one to edit it.' : ' Use <b>+ Box</b> to put a second picture somewhere else on this projector.'} Click a corner or mask point, then use the arrow keys for 1-pixel moves (Shift for 10). Red shapes are masks: black over everything on this projector.</p>
      <p class="warn" id="crossWarn" hidden>The corners are crossed, so this box can’t be pinned. Move them back into a four-sided shape.</p>`;
    Projection.previewOutput($('#canvas iframe'), o.id, { grid: true });
    if (wl) Wireless.wireLink(o, () => { renderEditor(); renderSide(); });
    drawHandles();
    $('#outName').onfocus = $('#sfName').onfocus = () => UI.snapshot();
    $('#outName').oninput = e => { o.name = e.target.value; UI.changed(false); renderSide(); };
    $('#sfName').oninput = e => { sf.name = e.target.value; UI.changed(false); renderSide(); };
    $('#outScreen').onchange = e => { UI.snapshot(); Projection.close(o.id); o.screen = e.target.value; UI.changed(false); renderEditor(); renderSide(); };
    $('#openBtn').onclick = () => { if (Projection.isOpen(o.id)) Projection.close(o.id); else Projection.open(o); renderSide(); };
    $('#sfGrid').onchange = e => Projection.setGrid(sf.id, e.target.checked);
    $('#sfBright').onpointerdown = () => UI.snapshot();
    ed.querySelectorAll('[data-blend]').forEach(inp => {
      inp.onfocus = () => UI.snapshot();
      inp.oninput = () => {
        const k = inp.dataset.blend, v = parseFloat(inp.value); if (!isFinite(v)) return;
        sf.blend = sf.blend || { l: 0, r: 0, t: 0, b: 0, curve: 2.2 };
        sf.blend[k] = k === 'curve' ? clamp(v, 1, 3.5) : clamp(v, 0, 50) / 100;
        UI.changed(false);
      };
    });
    $('#sfBright').oninput = e => { sf.brightness = +e.target.value; $('#sfBrightV').textContent = Math.round(sf.brightness * 100) + '%'; UI.changed(false); };
    $('#resetC').onclick = () => { UI.snapshot(); sf.corners = [[0, 0], [1, 0], [1, 1], [0, 1]]; UI.changed(false); drawHandles(); };
    $('#addMask').onclick = () => {
      UI.snapshot();
      sf.masks.push({ id: uid(), name: 'Mask ' + (sf.masks.length + 1), points: [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]] });
      selHandle = { t: 'm', m: sf.masks.length - 1, i: 0 }; UI.changed(false); drawHandles(); renderSide(); $('#delMask').disabled = false;
    };
    $('#delMask').onclick = () => { if (selHandle?.t !== 'm') return; UI.snapshot(); sf.masks.splice(selHandle.m, 1); selHandle = null; UI.changed(false); renderEditor(); renderSide(); };
    $('#delSurf').onclick = async () => {
      if (!(await UI.confirmBox(`Delete “${sf.name}”? Video cues in it move to the first box.`))) return;
      UI.snapshot(); deleteBoxes([sf.id]);
      if (!Projection.boxesOn(o.id).length) st().surfaces.push(Model.newSurface(1, o.id, true));
      selId = null; UI.changed(true); render();
    };
    $('#delOut').onclick = async () => {
      if (st().outputs.length < 2) return toast('A show needs at least one projector.');
      if (!(await UI.confirmBox(`Delete “${o.name}” and its ${Projection.boxesOn(o.id).length} box(es)? Video cues on it move to the first box, unless they show on others too.`))) return;
      UI.snapshot(); Projection.close(o.id);
      deleteBoxes(Projection.boxesOn(o.id).map(s => s.id));
      st().outputs = st().outputs.filter(x => x !== o);
      selId = null; UI.changed(true); render();
    };
    wireDrag(sf, o);
  }

  function deleteBoxes(ids) {
    st().surfaces = st().surfaces.filter(s => !ids.includes(s.id));
    for (const [c] of Model.all(show())) {
      const v = c.visual; if (!v) continue;
      v.also = (v.also || []).filter(id => !ids.includes(id));
      if (ids.includes(v.surface)) v.surface = v.also.shift() || null;
    }
  }

  function drawHandles() {
    const sf = box(), svg = $('#handles'), cv = $('#canvas'); if (!svg || !sf) return;
    const W = cv.clientWidth, H = cv.clientHeight;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const P = ([x, y]) => [x * W, y * H];
    let s = '';
    for (const other of Projection.boxesOn(sf.output)) {
      if (other.id === sf.id) continue;
      const pts = other.corners.map(P);
      const cx = pts.reduce((a, p) => a + p[0], 0) / 4, cy = pts.reduce((a, p) => a + p[1], 0) / 4;
      s += `<g class="otherbox" data-id="${other.id}" style="cursor:pointer"><polygon points="${pts.map(p => p.join(',')).join(' ')}" fill="#ffffff08" stroke="#9aa0a6" stroke-width="1.5" stroke-dasharray="6 5"/>
        <text x="${cx}" y="${cy}" text-anchor="middle" font-size="13" fill="#d0d0d0" font-family="system-ui,sans-serif" style="paint-order:stroke;stroke:#000;stroke-width:3px">${esc(other.name)}</text></g>`;
    }
    sf.masks.forEach((m, mi) => {
      s += `<polygon points="${m.points.map(p => P(p).join(',')).join(' ')}" fill="#E2555533" stroke="#E25555" stroke-width="1.5" stroke-dasharray="5 4"/>`;
      m.points.forEach((p, i) => { const [x, y] = P(p); const on = selHandle?.t === 'm' && selHandle.m === mi && selHandle.i === i; s += `<g class="handle ${on ? 'sel' : ''}" data-t="m" data-m="${mi}" data-i="${i}"><circle cx="${x}" cy="${y}" r="7" fill="#E25555"/></g>`; });
    });
    s += `<polygon points="${sf.corners.map(p => P(p).join(',')).join(' ')}" fill="none" stroke="#FFB020" stroke-width="2"/>`;
    sf.corners.forEach((p, i) => {
      const [x, y] = P(p); const on = selHandle?.t === 'c' && selHandle.i === i;
      s += `<g class="handle ${on ? 'sel' : ''}" data-t="c" data-i="${i}"><circle cx="${x}" cy="${y}" r="13" fill="#FFB020"/><text x="${x}" y="${y + 5}" text-anchor="middle" font-size="14" font-weight="800" fill="#1C1D20" font-family="system-ui,sans-serif" pointer-events="none">${i + 1}</text></g>`;
    });
    svg.innerHTML = s;
    $('#crossWarn').hidden = Warp.usable(sf.corners.map(([x, y]) => [x * W, y * H]));
  }

  function point(sf, h) { return h.t === 'c' ? sf.corners[h.i] : sf.masks[h.m]?.points[h.i]; }

  function wireDrag(sf, o) {
    const cv = $('#canvas'), svg = $('#handles');
    let drag = null;
    svg.onpointerdown = e => {
      const g = e.target.closest('.handle');
      if (!g) {
        const ob = e.target.closest('.otherbox');
        if (ob) { selId = ob.dataset.id; selHandle = null; render(); }
        return;
      }
      const h = g.dataset.t === 'c' ? { t: 'c', i: +g.dataset.i } : { t: 'm', m: +g.dataset.m, i: +g.dataset.i };
      selHandle = h; UI.snapshot();
      const p = point(sf, h);
      // Relative drag: the point moves with the pointer from where it was; it doesn't jump.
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
      const [ow, oh] = Projection.outputSize(o), step = e.shiftKey ? 10 : 1, p = point(sf, selHandle); if (!p) return;
      if (!e.repeat) UI.snapshot();
      if (e.key === 'ArrowLeft') p[0] = clamp(p[0] - step / ow, 0, 1);
      if (e.key === 'ArrowRight') p[0] = clamp(p[0] + step / ow, 0, 1);
      if (e.key === 'ArrowUp') p[1] = clamp(p[1] - step / oh, 0, 1);
      if (e.key === 'ArrowDown') p[1] = clamp(p[1] + step / oh, 0, 1);
      drawHandles(); UI.changed(false);
    };
    new ResizeObserver(drawHandles).observe(cv);
  }

  /* Stage View: every box, flat */
  $('#stageBtn').onclick = () => {
    const list = st().surfaces;
    $('#stageBody').innerHTML = list.length ? list.map(s => `<div><b>${esc(Model.surfaceLabel(show(), s))}</b><div class="pv"><iframe src="projector.html?preview&flat" data-id="${s.id}" title="${esc(s.name)}"></iframe></div></div>`).join('')
      : '<p>No boxes yet. Add one in Projection.</p>';
    $$('#stageBody iframe').forEach(f => Projection.previewBox(f, f.dataset.id));
    $('#stageDlg').showModal();
  };
  $('#stageDlg').addEventListener('close', () => { $('#stageBody').innerHTML = ''; });
  dlg.addEventListener('close', () => { body.innerHTML = ''; UI.render(); });

  return { render };
})();
