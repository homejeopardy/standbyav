/* Standby AV: the operator screen. Start screen, cue list, standby and GO, the playing list,
   the inspector, keyboard, adding cues from files, autosave and undo. */
'use strict';

const UI = (() => {
  let show = null;
  let mode = 'run';
  let sel = null;                 // selected cue id (edit mode)
  let missing = new Set();        // media ids this browser doesn't have
  let undo = [], redo = [];
  let saveTimer = null, savedAt = 0;
  let pendingFileFor = null;      // cue id whose file is being replaced
  let pendingAdd = null;          // 'sound' | 'video'

  /* ---------- start screen ---------- */

  async function home() {
    if (show) await saveNow();
    Engine.stopAll(true);
    show = null;
    $('#app').hidden = true; $('#start').hidden = false;
    const list = await Store.listShows();
    $('#showList').innerHTML = list.length ? list.map(s => `<div class="showrow" data-id="${s.id}"><b>${esc(s.name)}</b><small>${s.cues} cues · ${new Date(s.modified).toLocaleDateString()}</small><button data-del="${s.id}" title="Delete from this browser">✕</button></div>`).join('')
      : '<p class="muted">No shows yet. Make a new one, or open one from GitHub.</p>';
    const isChrome = !!window.chrome && 'getScreenDetails' in window;
    $('#browserNote').textContent = isChrome ? '' : 'Use Google Chrome: other browsers can’t choose the sound output or put video on a projector.';
  }
  $('#showList').addEventListener('click', async e => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      const s = await Store.getShow(del.dataset.del);
      if (s && await confirmBox(`Delete “${s.name}” from this browser? A copy on GitHub isn’t touched.`)) { await Store.deleteShow(s.id); home(); }
      return;
    }
    const row = e.target.closest('.showrow');
    if (row) openShow(await Store.getShow(row.dataset.id));
  });
  $('#newShow').onclick = async () => { const s = Model.newShow('New show'); await Store.putShow(s); openShow(s); };
  $('#importFile').onclick = () => $('#importInput').click();
  $('#importInput').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const s = JSON.parse(await f.text());
      if (!Array.isArray(s.cues)) throw 0;
      s.id = s.id || uid(); s.modified = Date.now();
      await Store.putShow(Model.migrate(s)); openShow(s);
      toast('Imported. Its sound and video files still need adding, or open it from GitHub instead.', 5000);
    } catch (err) { toast('That isn’t a Standby AV show file.'); }
  };
  $('#openGitHub').onclick = () => GH.openDialog('open');

  async function openShow(s) {
    if (!s) return;
    show = Model.migrate(s);
    undo = []; redo = []; sel = null;
    $('#start').hidden = true; $('#app').hidden = false;
    $('#showName').value = show.name;
    mode = 'edit';
    Engine.load(show);
    Clock.load();
    await checkMissing();
    render();
    Store.persist();
    Projection.loadScreens(false).then(() => render());
  }

  async function checkMissing() {
    missing = new Set();
    for (const [c] of Model.walk(show.cues)) {
      const f = c.sound?.file || (c.visual?.content === 'media' ? c.visual.file : null);
      if (f && !(await Store.hasMedia(f))) missing.add(f);
    }
  }
  const fileOf = c => c.kind === 'sound' ? c.sound.file : (c.kind === 'video' && c.visual.content === 'media') ? c.visual.file : null;
  const isMissing = c => { const f = fileOf(c); return c.kind === 'sound' || (c.kind === 'video' && c.visual.content === 'media') ? (!f || missing.has(f)) : false; };

  /* ---------- editing, undo, saving ---------- */

  function snapshot() { undo.push(JSON.stringify({ cues: show.cues, settings: show.settings, name: show.name })); if (undo.length > 60) undo.shift(); redo = []; }
  function restore(json) { const o = JSON.parse(json); show.cues = o.cues; show.settings = o.settings; show.name = o.name; $('#showName').value = show.name; changed(true); }
  function doUndo() { if (!undo.length) return toast('Nothing to undo'); redo.push(JSON.stringify({ cues: show.cues, settings: show.settings, name: show.name })); restore(undo.pop()); }
  function doRedo() { if (!redo.length) return; undo.push(JSON.stringify({ cues: show.cues, settings: show.settings, name: show.name })); restore(redo.pop()); }

  /** Something in the show changed: save soon and redraw. */
  function changed(full = true) {
    show.modified = Date.now();
    clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 600);
    $('#saveStatus').textContent = 'Saving…';
    if (Engine.standby && !Model.find(show, Engine.standby)) Engine.standby = show.cues[0]?.id || null;
    if (!Engine.standby && show.cues.length) Engine.standby = show.cues[0].id;
    Engine.prepareUpcoming();
    if (full) render(); else { renderList(); renderStandby(); }
  }
  async function saveNow() {
    clearTimeout(saveTimer);
    if (!show) return;
    await Store.putShow(show);
    savedAt = Date.now();
    $('#saveStatus').textContent = 'Saved in this browser' + (GH.lastSaved(show.id) ? ' · GitHub ' + GH.lastSaved(show.id) : '');
  }
  $('#showName').addEventListener('focus', snapshot);
  $('#showName').addEventListener('input', e => { show.name = e.target.value || 'Untitled show'; changed(false); });

  function nextNum(list) {
    let m = 0;
    for (const c of list) { const n = parseFloat(c.num); if (isFinite(n) && n > m) m = n; }
    return String(Math.floor(m) + 1);
  }
  /** Where a new cue goes: after the selected cue, else at the end. */
  function insertCue(c) {
    let list = show.cues, at = list.length;
    if (sel && Model.find(show, sel)) {
      const s = Model.find(show, sel);
      list = Model.listOf(show, sel); at = list.findIndex(x => x.id === sel) + 1;
    }
    if (list === show.cues && !c.num) c.num = nextNum(show.cues);
    list.splice(at, 0, c);
    sel = c.id;
    return c;
  }

  function addCue(kind) {
    if (kind === 'sound') { pendingAdd = 'sound'; pickFiles('audio/*,.wav,.aif,.aiff,.mp3,.m4a,.flac'); return; }
    if (kind === 'video-media') { pendingAdd = 'video'; pickFiles('video/*,image/*,.mov,.mp4,.m4v'); return; }
    snapshot();
    let c;
    if (kind.startsWith('video-')) {
      c = Model.newCue('video'); c.visual = Model.newVisual(kind.slice(6));
      ensureSurface();
    } else c = Model.newCue(kind);
    if (kind === 'fade') {
      const target = [...Engine.playing()].pop()?.cue || prevMedia();
      if (target) c.fade.target = target.id;
      c.fade.shape = 'smooth';
    }
    if (Model.control.includes(kind)) {
      const s0 = sel && Model.find(show, sel);
      const target = kind === 'goto' ? s0 : (s0 && !Model.control.includes(s0.kind) && s0.kind !== 'memo' ? s0 : prevMedia());
      if (target && target.id !== c.id) c.ctl.target = target.id;
    }
    insertCue(c);
    setMode('edit');
    changed();
  }
  /** A sound or picture cue with no file yet (the deck can't open Chrome's file chooser). */
  function addEmpty(kind) {
    snapshot();
    const c = Model.newCue(kind === 'sound' ? 'sound' : 'video');
    if (c.kind === 'video') { c.visual = Model.newVisual('media'); ensureSurface(); }
    insertCue(c);
    setMode('edit');
    changed();
    toast(`New ${kind === 'sound' ? 'sound' : 'picture'} cue ${c.num || ''}: drop a file on it, or click “Choose file”.`, 5000);
    return c;
  }
  /** The nearest sound or video cue above the selection (a fade usually fades that). */
  function prevMedia() {
    const flat = [...Model.walk(show.cues)].map(([c]) => c);
    let i = sel ? flat.findIndex(c => c.id === sel) : flat.length - 1;
    for (; i >= 0; i--) if (flat[i].kind === 'sound' || flat[i].kind === 'video') return flat[i];
    return null;
  }
  function ensureSurface() {
    const st = show.settings;
    if (!st.outputs.length) st.outputs.push(Model.newOutput(1));
    if (!st.surfaces.length) st.surfaces.push(Model.newSurface(1, st.outputs[0].id, true));
  }

  function pickFiles(accept) { const i = $('#fileInput'); i.accept = accept; i.multiple = !pendingFileFor; i.click(); }
  $('#fileInput').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) { pendingFileFor = null; return; }
    if (pendingFileFor) { const id = pendingFileFor; pendingFileFor = null; await replaceFile(id, files[0]); }
    else await addFiles(files, pendingAdd);
    pendingAdd = null;
  };

  async function describe(file) {
    const kind = Media.kind(file.name) || (file.type.startsWith('audio') ? 'audio' : file.type.startsWith('video') ? 'video' : file.type.startsWith('image') ? 'image' : null);
    if (!kind) return null;
    const m = await Store.addMedia(file);
    missing.delete(m.id);
    const url = await Store.url(m.id);
    const info = { kind, id: m.id, name: file.name, size: m.size, duration: null, sound: true };
    if (kind !== 'image') info.duration = await Media.duration(url, kind);
    if (kind === 'video') info.sound = await Media.hasSound(url);
    return info;
  }

  async function addFiles(files, want) {
    toast(`Adding ${files.length} file${files.length > 1 ? 's' : ''}…`, 10000);
    snapshot();
    let added = 0, skipped = [], unplayable = [];
    for (const f of files) {
      let info;
      try { info = await describe(f); } catch (err) { console.error(err); }
      if (!info) { skipped.push(f.name); continue; }
      if (info.kind !== 'image' && info.duration == null) unplayable.push(f.name);
      let c;
      if (info.kind === 'audio') {
        c = Model.newCue('sound');
        Object.assign(c.sound, { file: info.id, fileName: info.name, duration: info.duration });
      } else {
        ensureSurface();
        c = Model.newCue('video');
        Object.assign(c.visual, { file: info.id, fileName: info.name, isMovie: info.kind === 'video', duration: info.duration, playSound: info.sound });
      }
      insertCue(c); added++;
    }
    changed();
    toast(added ? `Added ${added} cue${added > 1 ? 's' : ''}${skipped.length ? `. Skipped ${skipped.join(', ')} (not a sound, video or picture).` : '.'}` : 'Nothing added: those aren’t sound, video or picture files.', 4000);
    if (unplayable.length) toast(`Chrome can’t play ${unplayable.join(', ')}. Convert it to WAV, MP3 or MP4 (AIFF and some .mov files don’t work in Chrome).`, 8000);
    else if (big(files)) toast('Note: files over 95 MB can’t go to GitHub. They stay in this browser only.', 6000);
  }
  const big = files => files.some(f => f.size > 95e6);

  async function replaceFile(id, file) {
    const c = Model.find(show, id); if (!c) return;
    const info = await describe(file);
    if (!info) return toast('That isn’t a sound, video or picture file.');
    snapshot();
    if (c.kind === 'sound') {
      if (info.kind !== 'audio' && info.kind !== 'video') return toast('A sound cue needs a sound file.');
      Object.assign(c.sound, { file: info.id, fileName: info.name, duration: info.duration });
    } else {
      if (info.kind === 'audio') return toast('A video cue needs a movie or a picture.');
      Object.assign(c.visual, { file: info.id, fileName: info.name, isMovie: info.kind === 'video', duration: info.duration, playSound: info.sound && c.visual.playSound });
    }
    changed();
    if (big([file])) toast('Note: files over 95 MB can’t go to GitHub. This one stays in this browser only.', 6000);
  }

  // Drag files from the Finder / Files app onto the list
  const listEl = $('#list');
  ['dragenter', 'dragover'].forEach(t => listEl.addEventListener(t, e => {
    if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); listEl.classList.add('droptarget'); }
  }));
  listEl.addEventListener('dragleave', e => { if (e.target === listEl) listEl.classList.remove('droptarget'); });
  listEl.addEventListener('drop', e => {
    listEl.classList.remove('droptarget');
    if (e.dataTransfer?.files?.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); }
  });

  /* ---------- the cue list ---------- */

  function thenText(c, isTop) {
    if (!isTop) return c.delay > 0 ? '' : '';
    if (c.after === 'auto') return 'next after ' + short(c.autoTime);
    if (c.after === 'follow') return 'next when done';
    return '';
  }
  const monOnly = c => (c.kind === 'sound' && c.sound.route === 'mons') || (c.kind === 'video' && c.visual.isMovie && c.visual.playSound && c.visual.route === 'mons');
  function lenText(c) { const l = Model.length(c); return typeof l === 'number' ? short(l) : (l || ''); }

  function renderList() {
    if (!show) return;
    const running = new Set(Engine.runs.filter(r => r.alive).map(r => r.cue.id));
    let html = '<div class="lhead"><span></span><span></span><span>CUE</span><span></span><span>NAME</span><span class="d" style="text-align:right">DELAY</span><span style="text-align:right">LENGTH</span><span class="then" style="text-align:right">THEN</span></div>';
    if (!show.cues.length) html += `<div class="empty"><b>No cues yet.</b><br>Drop sound, video or picture files here, or use <b>+ Add</b>.</div>`;
    for (const [c, parent] of Model.walk(show.cues)) {
      const isTop = !parent;
      const cls = ['row', c.armed === false ? 'disarmed' : '', Engine.runs.some(r => r.alive && r.paused && r.cue.id === c.id) ? 'paused' : '', isTop ? '' : 'child', c.id === Engine.standby ? 'standby' : '', mode === 'edit' && c.id === sel ? 'sel' : '', running.has(c.id) ? 'running' : ''].join(' ');
      const col = c.color || Model.colors[c.kind];
      html += `<div class="${cls}" data-id="${c.id}" draggable="${mode === 'edit'}">
        <span class="mark">${c.id === Engine.standby ? '▶' : ''}</span><span class="k" style="background:${col}"></span>
        <span class="num">${esc(c.num)}</span><span class="ic" title="${Model.kinds[c.kind].label}">${Model.kinds[c.kind].icon}</span>
        <span class="nm">${c.flag ? '<span class="flag" title="Flagged for later">⚑</span>' : ''}${esc(Model.title(c, show))}${monOnly(c) ? '<span class="tag" title="Plays only on the monitors">MONITORS</span>' : ''}${c.armed === false ? '<span class="tag off" title="Disarmed: does nothing when it fires">DISARMED</span>' : ''}${c.hotkey ? `<span class="tag key" title="Hotkey">${esc(Triggers.keyName(c.hotkey))}</span>` : ''}${c.midiIn ? '<span class="tag key" title="MIDI trigger: ' + esc(Midi.describe(c.midiIn)) + '">MIDI</span>' : ''}${c.clockAt ? `<span class="tag key" title="Starts by itself at this time of day">${esc(c.clockAt)}</span>` : ''}${isMissing(c) ? '<span class="miss">missing file</span>' : ''}</span>
        <span class="d">${c.delay > 0 ? short(c.delay) : ''}</span><span class="len">${running.has(c.id) ? (Engine.runs.some(r => r.alive && r.paused && r.cue.id === c.id) ? 'paused' : 'playing') : esc(lenText(c))}</span>
        <span class="then">${esc(thenText(c, isTop))}</span><i class="prog" style="width:0"></i></div>`;
    }
    listEl.innerHTML = html;
  }

  listEl.addEventListener('click', e => {
    const row = e.target.closest('.row'); if (!row) return;
    const id = row.dataset.id;
    if (mode === 'run') { const top = topOf(id); Engine.standby = top; }
    else { sel = id; }
    render();
  });
  listEl.addEventListener('dblclick', e => { const row = e.target.closest('.row'); if (row && mode === 'run') { sel = row.dataset.id; setMode('edit'); } });
  const topOf = id => { let c = Model.find(show, id); for (let p = Model.parentOf(show, id); p; p = Model.parentOf(show, p.id)) c = p; return c.id; };

  // Reordering by dragging rows (edit mode)
  let dragId = null;
  listEl.addEventListener('dragstart', e => { const row = e.target.closest('.row'); if (!row) return; dragId = row.dataset.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); });
  listEl.addEventListener('dragover', e => {
    if (!dragId) return;
    const row = e.target.closest('.row'); if (!row) return;
    e.preventDefault();
    $$('.row', listEl).forEach(r => r.classList.remove('drop-before', 'drop-after', 'drop-into'));
    const c = Model.find(show, row.dataset.id), r = row.getBoundingClientRect(), y = (e.clientY - r.top) / r.height;
    row.classList.add(c.kind === 'group' && y > 0.3 && y < 0.7 ? 'drop-into' : y < 0.5 ? 'drop-before' : 'drop-after');
  });
  listEl.addEventListener('drop', e => {
    if (!dragId) return;
    const row = e.target.closest('.row'); const id = dragId; dragId = null;
    if (!row || row.dataset.id === id) return render();
    e.preventDefault();
    const where = row.classList.contains('drop-into') ? 'into' : row.classList.contains('drop-before') ? 'before' : 'after';
    moveCue(id, row.dataset.id, where);
  });
  listEl.addEventListener('dragend', () => { dragId = null; $$('.row', listEl).forEach(r => r.classList.remove('drop-before', 'drop-after', 'drop-into')); });

  function moveCue(id, targetId, where) {
    const c = Model.find(show, id);
    for (const [x] of Model.walk([c])) if (x.id === targetId) return toast('Can’t put a group inside itself.');
    snapshot();
    const from = Model.listOf(show, id); from.splice(from.findIndex(x => x.id === id), 1);
    if (where === 'into') Model.find(show, targetId).children.push(c);
    else { const to = Model.listOf(show, targetId); const i = to.findIndex(x => x.id === targetId); to.splice(where === 'before' ? i : i + 1, 0, c); }
    changed();
  }

  /* ---------- standby, GO, playing ---------- */

  function renderStandby() {
    const c = Engine.standby && Model.find(show, Engine.standby);
    $('#sbName').innerHTML = c ? `<span class="n">${esc(c.num)}</span>${esc(Model.title(c, show))}` : '<span class="muted">End of the cue list</span>';
    $('#go').disabled = !c;
    const la = Engine.loadAt;
    if (la > 0 && c) $('#sbName').insertAdjacentHTML('beforeend', `<div class="loaded">starts at ${clock(la)} <button id="unload" title="Start from the top">✕</button></div>`);
    $('#pauseBtn').innerHTML = Engine.anyPaused && !Engine.runs.some(r => r.alive && !r.paused && !r.stopping) ? 'Carry on <kbd>P</kbd>' : 'Pause all <kbd>P</kbd>';
    $('#pauseBtn').classList.toggle('on', Engine.anyPaused);
    $('#sbNote').hidden = !(c && c.notes);
    $('#sbNote').textContent = c?.notes || '';
    $('#banners').innerHTML = (Projection.blackout ? '<div class="banner">BLACKOUT · B to bring the picture back</div>' : '') + (Engine.rehearsal ? '<div class="banner reh">REHEARSAL · no automatic follows</div>' : '');
    $('#boBtn').classList.toggle('on', Projection.blackout);
    $('#rehBtn').classList.toggle('on', Engine.rehearsal);
  }

  function renderSide() {
    const body = $('#sideBody');
    const c = mode === 'edit' && sel && Model.find(show, sel);
    body.innerHTML = (c ? Inspector.html(c) : '') + '<div class="h">PLAYING</div><div id="playList"></div>'
      + '<div class="h clockh">SHOW CLOCK <button data-clock="edit" title="Name and order the sections">Sections…</button></div><div id="clockBox"></div>';
    if (c) Inspector.wire(body.querySelector('.insp'), c);
    renderPlaying(); renderClock();
  }

  /* ---------- show clock ---------- */
  let clockSig = '';
  function renderClock() {
    const box = $('#clockBox'); if (!box || !show) return;
    const v = Clock.view();
    const sig = JSON.stringify([v.sections.map(x => [x.name, x.state, x.secs, x.brk]), v.total, v.section, v.ended, v.left]);
    if (sig === clockSig && box.childElementCount) return;
    clockSig = sig;
    const rows = v.sections.map((x, i) => `<div class="cs ${x.state}"><span class="ci">${x.state === 'now' ? '▶' : i + 1}</span><span class="cn">${esc(x.name)}${x.brk ? ' <small>break</small>' : ''}</span><span class="ct">${x.secs != null ? hms(x.secs) : '–'}</span></div>`).join('');
    const big = v.started ? `<div class="cbig"><div><small>TOTAL</small><b>${hms(v.total)}</b></div><div><small>${esc(v.ended ? 'ENDED' : v.name.toUpperCase())}</small><b>${v.ended ? '–' : hms(v.section)}</b></div>${v.brk ? `<div class="${v.left < 60 ? 'late' : ''}"><small>BACK IN</small><b>${hms(v.left)}</b></div>` : ''}</div>` : '';
    const nextLabel = v.ended ? '' : !v.started ? 'Start ' + esc(v.sections[0]?.name || 'the clock') : v.next ? 'Start ' + esc(v.next) : 'End the show';
    box.innerHTML = big + (v.sections.length ? rows : '<p class="muted">No sections. Click Sections… to add some.</p>')
      + `<div class="cbtns">${nextLabel && v.sections.length ? `<button data-clock="next">${nextLabel} ▸</button>` : ''}${v.started ? '<button data-clock="reset">Reset</button>' : ''}</div>`;
  }
  Clock.onChange(() => { clockSig = ''; renderClock(); });
  $('#sideBody').addEventListener('click', async e => {
    const b = e.target.closest('[data-clock]'); if (!b) return;
    const a = b.dataset.clock;
    if (a === 'next') Clock.next();
    if (a === 'reset' && await confirmBox('Reset the show clock to zero?')) Clock.reset();
    if (a === 'edit') openClockDlg();
  });
  function openClockDlg() {
    const dlg = $('#clockDlg'), body = $('#clockBody');
    const list = show.settings.clock.sections;
    const draw = () => {
      body.innerHTML = list.map((x, i) => `<div class="csr" data-i="${i}">
          <input data-f="name" value="${esc(x.name)}" aria-label="Section name">
          <label><input type="checkbox" data-f="brk" ${x.brk ? 'checked' : ''}> break</label>
          ${x.brk ? `<input type="number" data-f="length" min="0" step="1" value="${x.length || 0}" aria-label="Break length in minutes"><span class="muted">min</span>` : '<span></span><span></span>'}
          <button data-m="-1" title="Move up" ${i ? '' : 'disabled'}>↑</button><button data-m="1" title="Move down" ${i < list.length - 1 ? '' : 'disabled'}>↓</button><button data-x title="Remove">✕</button>
        </div>`).join('') + '<p><button data-add>+ Add section</button></p><p class="muted">A break counts down its length on the deck and here. To start a section from a cue, pick it under “Starts clock section” in that cue’s options.</p>';
    };
    body.oninput = e => { const r = e.target.closest('.csr'); if (!r) return; const x = list[+r.dataset.i], f = e.target.dataset.f; if (f === 'name') x.name = e.target.value || 'Section'; if (f === 'length') x.length = Math.max(0, parseFloat(e.target.value) || 0); changed(false); clockSig = ''; renderClock(); };
    body.onchange = e => { if (e.target.dataset.f === 'brk') { const x = list[+e.target.closest('.csr').dataset.i]; x.brk = e.target.checked; if (x.brk && !x.length) x.length = 15; changed(false); draw(); clockSig = ''; renderClock(); } };
    body.onclick = e => {
      const r = e.target.closest('.csr');
      if (e.target.closest('[data-add]')) { snapshot(); list.push({ id: uid(), name: 'Section ' + (list.length + 1), brk: false, length: 0 }); }
      else if (r && e.target.closest('[data-m]')) { snapshot(); const i = +r.dataset.i, j = i + +e.target.dataset.m; [list[i], list[j]] = [list[j], list[i]]; }
      else if (r && e.target.closest('[data-x]')) { snapshot(); const [gone] = list.splice(+r.dataset.i, 1); for (const [c] of Model.walk(show.cues)) if (c.clock === gone.id) c.clock = null; }
      else return;
      changed(false); draw(); clockSig = ''; renderClock();
    };
    draw();
    dlg.showModal();
  }

  function renderPlaying() {
    const box = $('#playList'); if (!box) return;
    const list = Engine.playing();
    box.innerHTML = list.length ? list.map(r => `<div class="play" data-iid="${r.iid}"><span>${esc(r.cue.num)} ${esc(Model.title(r.cue, show))}${r.error ? ' <span class="warn">(' + r.error + ')</span>' : ''}</span><span class="t"></span><button data-pp title="${r.paused ? 'Carry on' : 'Pause'}">${r.paused ? '▶' : '❙❙'}</button><button data-stop title="Stop this cue">■</button><div class="bar"><i></i></div></div>`).join('')
      : '<p class="muted">Nothing playing.</p>';
  }
  $('#sideBody').addEventListener('click', e => {
    const b = e.target.closest('.play button'); if (!b) return;
    const r = Engine.runs.find(x => x.iid === b.closest('.play').dataset.iid);
    if (!r) return;
    if (b.dataset.pp != null) { r.paused ? Engine.resumeRun(r) : Engine.pauseRun(r); renderPlaying(); }
    else Engine.stop(r);
  });

  /** Moving parts, every frame: times, progress bars, meters, clock. */
  function frame() {
    if (show && !$('#app').hidden) {
      for (const el of $$('#playList .play')) {
        const r = Engine.runs.find(x => x.iid === el.dataset.iid); if (!r) continue;
        const t = Engine.timing(r);
        el.querySelector('.t').textContent = t.paused ? 'paused' : t.live ? 'live ' + clock(t.elapsed) : t.label === 'delay' ? 'delay ' + clock(t.total - t.elapsed) : t.total ? '−' + clock(t.total - t.elapsed) : t.loop ? clock(t.elapsed) + ' loop' : t.up ? 'on screen' : clock(t.elapsed);
        el.querySelector('.bar i').style.width = t.total ? clamp(t.elapsed / t.total * 100, 0, 100) + '%' : '0';
      }
      for (const row of $$('.row.running', listEl)) {
        const r = Engine.runs.find(x => x.alive && x.cue.id === row.dataset.id); if (!r) continue;
        const t = Engine.timing(r);
        row.querySelector('.prog').style.width = t.total ? clamp(t.elapsed / t.total * 100, 0, 100) + '%' : '100%';
      }
      const m = Sound.meters();
      $('#mtrM').style.width = clamp((m.mains + 60) / 60 * 100, 0, 100) + '%';
      $('#mtrN').style.width = clamp((m.mons + 60) / 60 * 100, 0, 100) + '%';
      $('#clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      renderClock();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  function renderStatus() {
    const p = Sound.prefs;
    const dev = p.deviceLabel || 'Default output';
    if (!Sound.ready) $('#outStatus').innerHTML = `<span class="dot warn"></span>Sound starts on the first GO · ${esc(dev)}`;
    else $('#outStatus').innerHTML = `<span class="dot${Sound.channels < 4 ? ' warn' : ''}"></span>${esc(dev)} · ${Sound.channels < 4 ? (Sound.channels + (Sound.channels === 1 ? ' output' : ' outputs') + ': monitors are silent') : 'mains 1–2, monitors 3–4'}`;
    $('#mtrNWrap').hidden = Sound.ready && Sound.channels < 4;
  }

  function render() {
    if (!show) return;
    renderList(); renderStandby(); renderSide(); renderStatus();
    $('#runMode').classList.toggle('on', mode === 'run');
    $('#editMode').classList.toggle('on', mode === 'edit');
  }

  let engineRedraw = 0;
  Engine.onChange(() => {
    if (!show) return;
    cancelAnimationFrame(engineRedraw);
    engineRedraw = requestAnimationFrame(() => {
      renderList(); renderStandby();
      const pl = $('#playList');
      const ids = Engine.playing().map(r => r.iid + (r.paused ? 'p' : '')).join();
      if (pl && pl.dataset.ids !== ids) { renderPlaying(); $('#playList').dataset.ids = ids; }
    });
  });
  Sound.onChange(renderStatus);
  Projection.onChange(() => { if (show) renderStandby(); });

  function setMode(m) { mode = m; if (m === 'edit' && !sel) sel = Engine.standby; render(); modeListeners.forEach(f => f(m)); }
  const modeListeners = new Set();
  $('#runMode').onclick = () => setMode('run');
  $('#editMode').onclick = () => setMode('edit');
  $('#homeBtn').onclick = home;
  $('#go').onclick = () => { Engine.go().then(renderStatus); };
  $('#fadeAllBtn').onclick = () => Engine.fadeAll();
  $('#pauseBtn').onclick = () => Engine.togglePause();
  $('#loadBtn').onclick = () => openLoad();
  $('#sbName').addEventListener('click', e => { if (e.target.closest('#unload')) Engine.loadAt = 0; });
  /* Load to time: the next GO starts the standby cue part-way in. */
  function openLoad() {
    const c = Engine.standby && Model.find(show, Engine.standby);
    if (!c) return toast('Nothing is standing by.');
    $('#loadWhat').innerHTML = `Standing by: <b>${esc(c.num)} ${esc(Model.title(c, show))}</b>`;
    $('#loadTime').value = Engine.loadAt ? clock(Engine.loadAt) : '';
    $('#loadDlg').showModal(); $('#loadTime').focus();
  }
  const parseTime = t => { t = String(t).trim(); if (!t) return 0; const p = t.split(':').map(Number); if (p.some(n => !isFinite(n))) return null; return p.reduce((a, n) => a * 60 + n, 0); };
  $('#loadOk').onclick = () => { const v = parseTime($('#loadTime').value); if (v == null) return toast('Type a time like 1:30'); Engine.loadAt = v; $('#loadDlg').close(); };
  $('#loadClear').onclick = () => { Engine.loadAt = 0; $('#loadDlg').close(); };
  $('#loadTime').addEventListener('keydown', e => { if (e.key === 'Enter') $('#loadOk').click(); });
  $('#panicBtn').onclick = () => Engine.panic();
  $('#boBtn').onclick = () => { Projection.setBlackout(!Projection.blackout); renderStandby(); };
  $('#rehBtn').onclick = () => { Engine.rehearsal = !Engine.rehearsal; };

  // Add menu
  const addPop = $('#addMenu .pop');
  $('#addBtn').onclick = e => { e.stopPropagation(); addPop.hidden = !addPop.hidden; };
  addPop.addEventListener('click', e => { const b = e.target.closest('[data-add]'); if (!b) return; addPop.hidden = true; addCue(b.dataset.add); });
  document.addEventListener('click', e => { if (!e.target.closest('#addMenu')) addPop.hidden = true; });

  /* ---------- cue actions (from the inspector and keys) ---------- */

  function deleteCue(id) {
    const c = Model.find(show, id); if (!c) return;
    snapshot();
    const list = Model.listOf(show, id), i = list.findIndex(x => x.id === id);
    list.splice(i, 1);
    sel = list[i]?.id || list[i - 1]?.id || null;
    changed();
  }
  function duplicate(id) {
    const c = Model.find(show, id); if (!c) return;
    snapshot();
    const d = copy(c);
    for (const [x] of Model.walk([d])) x.id = uid();
    const list = Model.listOf(show, id);
    if (list === show.cues) d.num = nextNum(show.cues);
    list.splice(list.findIndex(x => x.id === id) + 1, 0, d);
    sel = d.id; changed();
  }
  function nudge(id, dir) {
    const list = Model.listOf(show, id), i = list.findIndex(x => x.id === id), j = i + dir;
    if (j < 0 || j >= list.length) {
      const p = Model.parentOf(show, id);
      if (p) { snapshot(); const c = list[i]; list.splice(i, 1); const pl = Model.listOf(show, p.id); pl.splice(pl.findIndex(x => x.id === p.id) + (dir > 0 ? 1 : 0), 0, c); }
      return changed();
    }
    snapshot(); [list[i], list[j]] = [list[j], list[i]]; changed();
  }
  function outOfGroup(id) {
    const p = Model.parentOf(show, id); if (!p) return;
    snapshot();
    const c = Model.find(show, id);
    p.children.splice(p.children.findIndex(x => x.id === id), 1);
    const pl = Model.listOf(show, p.id); pl.splice(pl.findIndex(x => x.id === p.id) + 1, 0, c);
    changed();
  }

  /* ---------- keys ---------- */

  document.addEventListener('keydown', e => {
    if ($('#app').hidden || document.querySelector('dialog[open]')) return;
    const typing = !!e.target.matches?.('input,textarea,select,[contenteditable]');
    const cmd = e.metaKey || e.ctrlKey;
    if (cmd && e.key.toLowerCase() === 'z') { if (typing) return; e.preventDefault(); return e.shiftKey ? doRedo() : doUndo(); }
    if (cmd && e.key === 'Enter') { e.preventDefault(); const id = mode === 'edit' ? sel : Engine.standby; if (id) Engine.playOnly(id); return; }
    if (cmd && e.key.toLowerCase() === 'd' && mode === 'edit' && sel && !typing) { e.preventDefault(); return duplicate(sel); }
    if (typing) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat && now() - lastGo > 300) { lastGo = now(); $('#go').click(); } return; }
    if (e.key === 'Escape') { e.preventDefault(); return Engine.panic(); }
    if (Triggers.key(e)) return;
    if (cmd || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'p') return Engine.togglePause();
    if (k === 't') { e.preventDefault(); return openLoad(); }
    if (k === 'v') { const id = mode === 'edit' ? sel : Engine.standby; if (id) Engine.playOnly(id); return; }
    if (k === 'f') return Engine.fadeAll();
    if (k === 'b') return $('#boBtn').click();
    if (k === 'r') return $('#rehBtn').click();
    if (k === 'e') return setMode(mode === 'run' ? 'edit' : 'run');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      if (mode === 'run') { const i = show.cues.findIndex(c => c.id === Engine.standby); const j = clamp((i < 0 ? show.cues.length : i) + d, 0, show.cues.length - 1); Engine.standby = show.cues[j]?.id || null; }
      else { const flat = [...Model.walk(show.cues)].map(([c]) => c.id); const i = flat.indexOf(sel); sel = flat[clamp(i + d, 0, flat.length - 1)]; }
      return render();
    }
    if (mode === 'edit' && sel && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); return deleteCue(sel); }
    if (mode === 'edit' && /^[1-9]$/.test(e.key)) addCue(['sound', 'video-media', 'video-text', 'video-colour', 'video-spot', 'group', 'fade', 'wait', 'memo'][+e.key - 1]);
  });
  let lastGo = 0;

  /* ---------- sound output dialog ---------- */

  $$('dialog [data-close]').forEach(b => b.onclick = () => b.closest('dialog').close());
  $('#soundBtn').onclick = () => { renderSoundDlg(); $('#soundDlg').showModal(); };
  async function renderSoundDlg() {
    const devs = await Sound.devices();
    const p = Sound.prefs;
    const named = devs.some(d => d.label);
    $('#soundBody').innerHTML = `
      <p>Choose the SQ5+ (its USB connection). Mains go to USB 1–2 and the monitors to USB 3–4, so route those on the desk.</p>
      <label style="margin-bottom:10px">Output <select id="devSel" style="flex:1">
        <option value="">Computer’s default output</option>
        ${devs.filter(d => d.deviceId !== 'default').map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === p.deviceId ? 'selected' : ''}>${esc(d.label || 'Output ' + d.deviceId.slice(0, 6))}</option>`).join('')}
      </select></label>
      ${named ? '' : '<p><button id="unlockBtn">Show device names</button> Chrome hides the names until you allow the microphone once. Nothing is recorded.</p>'}
      <p id="chInfo">${Sound.ready ? (Sound.channels >= 4 ? 'This output has 4 or more channels: mains and monitors both work.' : 'This output has only ' + Sound.channels + ' channel' + (Sound.channels === 1 ? '' : 's') + ': the monitors will be silent.') : 'Sound starts with the first GO or test tone.'}</p>
      <div class="insp">
        <div class="f"><span>Mains level</span><div class="in"><input type="range" min="-40" max="10" step="1" value="${p.mainsDB}" data-m="mains"><span class="val">${p.mainsDB} dB</span><button data-tone="mains">Test tone</button></div></div>
        <div class="f"><span>Monitors level</span><div class="in"><input type="range" min="-40" max="10" step="1" value="${p.monsDB}" data-m="mons"><span class="val">${p.monsDB} dB</span><button data-tone="mons">Test tone</button></div></div>
      </div>
      <p class="muted" style="margin-top:12px">These belong to this computer, not the show. Test tones are 1 second at −20 dB.</p>
      <p><button id="midiOpen">MIDI…</button> <span class="muted">MIDI output for MIDI cues, and GO / Pause / Panic from a MIDI device</span></p>`;
    $('#midiOpen').onclick = () => { $('#soundDlg').close(); openMidi(); };
    $('#devSel').onchange = async e => {
      if (Engine.playing().length && !(await confirmBox('Changing the output stops everything that’s playing. Carry on?'))) { renderSoundDlg(); return; }
      Engine.stopAll(true);
      await Sound.setDevice(e.target.value, e.target.selectedOptions[0].textContent);
      renderSoundDlg(); renderStatus();
    };
    const ub = $('#unlockBtn'); if (ub) ub.onclick = async () => { await Sound.unlockNames(); renderSoundDlg(); };
    $$('#soundBody [data-m]').forEach(r => r.oninput = () => { Sound.setMaster(r.dataset.m, +r.value); r.nextElementSibling.textContent = r.value + ' dB'; });
    $$('#soundBody [data-tone]').forEach(b => b.onclick = async () => { await Sound.tone(b.dataset.tone); renderStatus(); $('#chInfo').textContent = Sound.channels >= 4 ? 'This output has 4 or more channels: mains and monitors both work.' : 'This output has only ' + Sound.channels + ' channel' + (Sound.channels === 1 ? '' : 's') + ': the monitors will be silent.'; });
  }

  /* ---------- MIDI settings ---------- */
  async function openMidi() {
    const dlg = $('#midiDlg'), body = $('#midiBody');
    const ctl = show.settings.midiCtl || (show.settings.midiCtl = { go: null, pause: null, panic: null });
    const draw = () => {
      if (!Midi.supported) { body.innerHTML = '<p>This browser has no MIDI. Use Chrome.</p>'; return; }
      if (!Midi.ready) { body.innerHTML = '<p>Chrome will ask once to let this site use MIDI devices.</p><p><button id="midiAllow" class="on">Allow MIDI</button></p>'; $('#midiAllow').onclick = async () => { await Midi.enable(); draw(); }; return; }
      const outs = Midi.outputs(), ins = Midi.inputs();
      const row = (k, label) => `<div class="f"><span>${label}</span><div class="in"><b>${Midi.learning && learnFor === k ? 'Waiting for MIDI… press a key or button' : esc(Midi.describe(ctl[k]))}</b><button data-learn="${k}">Learn</button>${ctl[k] ? `<button data-clear="${k}">Clear</button>` : ''}</div></div>`;
      body.innerHTML = `<div class="insp">
        <div class="f"><span>Send MIDI cues to</span><div class="in"><select id="midiOut">${outs.length ? outs.map(o => `<option ${o.name === Midi.prefs.out ? 'selected' : ''}>${esc(o.name)}</option>`).join('') : '<option value="">No MIDI outputs found</option>'}</select></div></div>
        <p class="muted">Inputs: ${ins.length ? ins.map(i => esc(i.name)).join(', ') : 'none connected'}</p>
        <div class="sec"></div>${row('go', 'GO')}${row('pause', 'Pause all')}${row('panic', 'Panic')}</div>
        <p class="muted" style="margin-top:10px">The output belongs to this computer. The GO / Pause / Panic messages are saved with the show. A cue can also have its own MIDI trigger (cue options → Triggers).</p>`;
      $('#midiOut').onchange = e => Midi.setOut(e.target.value);
    };
    let learnFor = null;
    body.onclick = e => {
      const l = e.target.closest('[data-learn]'), c = e.target.closest('[data-clear]');
      if (l) { learnFor = l.dataset.learn; Midi.learn(m => { snapshot(); ctl[learnFor] = { type: m.type === 'noteoff' ? 'note' : m.type, channel: m.channel, a: m.a }; learnFor = null; changed(false); draw(); }); draw(); }
      if (c) { snapshot(); ctl[c.dataset.clear] = null; changed(false); draw(); }
    };
    dlg.onclose = () => Midi.cancelLearn();
    draw(); dlg.showModal();
    if (!Midi.ready && Midi.supported) { await Midi.enable(); draw(); }
  }
  Midi.onChange(() => { if ($('#midiDlg').open && !Midi.learning) { /* port list changed */ } });

  function confirmBox(text) {
    return new Promise(res => {
      const d = document.createElement('dialog');
      d.className = 'small';
      d.innerHTML = `<div class="db"><p style="color:var(--ink);font-size:15px">${esc(text)}</p><div style="display:flex;gap:8px;justify-content:flex-end"><button data-v="0">Cancel</button><button class="on" data-v="1">OK</button></div></div>`;
      document.body.appendChild(d);
      d.addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) { d.close(); d.remove(); res(b.dataset.v === '1'); } });
      d.addEventListener('cancel', () => { d.remove(); res(false); });
      d.showModal();
    });
  }

  window.addEventListener('beforeunload', e => {
    if (show) { saveNow(); }
    if (Engine.playing().length) { e.preventDefault(); e.returnValue = ''; }
  });

  home();

  return {
    get show() { return show; }, get sel() { return sel; }, get mode() { return mode; }, setMode, addEmpty,
    onMode: f => modeListeners.add(f),
    changed, snapshot, render, openShow, home, saveNow, confirmBox, isMissing, checkMissing, openMidi,
    chooseFile(id) { pendingFileFor = id; const c = Model.find(show, id); pickFiles(c.kind === 'sound' ? 'audio/*,video/*' : 'video/*,image/*'); },
    deleteCue, duplicate, nudge, outOfGroup
  };
})();

/* ---------- the inspector ---------- */
const Inspector = (() => {
  const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const set = (o, path, v) => { const ks = path.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };

  const f = (label, inner, cls = '') => `<div class="f ${cls}"><span>${label}</span><div class="in">${inner}</div></div>`;
  const num = (c, k, opts = {}) => `<input type="number" data-k="${k}" data-t="${opts.nullable ? 'nnum' : 'num'}" step="${opts.step ?? 0.1}" ${opts.min != null ? `min="${opts.min}"` : ''} ${opts.max != null ? `max="${opts.max}"` : ''} value="${get(c, k) ?? ''}" placeholder="${opts.ph || ''}">${opts.unit ? `<span class="muted">${opts.unit}</span>` : ''}`;
  const txt = (c, k, ph = '') => `<input data-k="${k}" data-t="str" value="${esc(get(c, k))}" placeholder="${esc(ph)}" style="flex:1">`;
  const sel = (c, k, opts, t = 'str') => `<select data-k="${k}" data-t="${t}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(get(c, k)) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const chk = (c, k, label) => `<label><input type="checkbox" data-k="${k}" data-t="bool" ${get(c, k) ? 'checked' : ''}> ${label}</label>`;
  const col = (c, k) => `<input type="color" data-k="${k}" data-t="str" value="${esc(get(c, k) || '#000000')}">`;
  const rng = (c, k, min, max, step, fmt) => `<input type="range" data-k="${k}" data-t="num" min="${min}" max="${max}" step="${step}" value="${get(c, k)}" data-fmt="${fmt}"><span class="val">${fmtVal(get(c, k), fmt)}</span>`;
  function fmtVal(v, fmt) {
    if (fmt === 'pan') return Math.abs(v) < 0.01 ? 'Centre' : Math.round(Math.abs(v) * 100) + '% ' + (v < 0 ? 'left' : 'right');
    if (fmt === 'rate') return Math.round(v * 100) + '%';
    if (fmt === 'duck') return v >= 0 ? 'Off' : Math.round(v) + ' dB';
    if (fmt === 'off') return Math.abs(v) < 0.005 ? '0' : (v > 0 ? '+' : '−') + Math.round(Math.abs(v) * 100) + '%'; if (fmt === 'db') return v <= SILENCE_DB ? '−∞ dB' : (v > 0 ? '+' : '') + Math.round(v) + ' dB'; if (fmt === 'pct') return Math.round(v * 100) + '%'; return v; }

  /* Sections that fold away; which ones are open is remembered in this browser. */
  const openSecs = new Set(JSON.parse(localStorage.getItem('sav-insp-open') || '[]'));
  const more = (id, title, inner) => `<details class="more" data-sec="${id}" ${openSecs.has(id) ? 'open' : ''}><summary>${title}</summary>${inner}</details>`;
  const pct = (c, k, min, max, step) => rng(c, k, min, max, step, 'pct');

  function fileRow(c, which) {
    const o = which === 'sound' ? c.sound : c.visual;
    const miss = UI.isMissing(c);
    return f('File', `<div class="file" style="flex:1"><b class="${miss ? 'miss' : ''}" title="${esc(o.fileName)}">${o.fileName ? esc(o.fileName) + (miss ? ' (missing)' : '') : 'None'}</b><button data-act="file">${o.file ? 'Replace…' : 'Choose…'}</button></div>`);
  }

  function html(c) {
    const show = UI.show, top = !Model.parentOf(show, c.id);
    let h = `<div class="insp"><div class="h">${Model.kinds[c.kind].label.toUpperCase()} CUE</div>`;
    h += f('Number', txt(c, 'num')) + f('Name', txt(c, 'name', Model.title(c, show)));
    h += f('Delay', num(c, 'delay', { min: 0, unit: 's' }));
    if (top) h += f('Then', sel(c, 'after', [['go', 'Wait for GO'], ['auto', 'Start next after…'], ['follow', 'Start next when done']]) + (c.after === 'auto' ? num(c, 'autoTime', { min: 0, unit: 's' }) : ''));
    if (top && show.settings.clock?.sections.length) h += f('Starts clock section', sel(c, 'clock', [['', '—'], ...show.settings.clock.sections.map(x => [x.id, x.name])]));
    h += f('Flag', chk(c, 'flag', 'Flag for later') + ' ' + chk(c, 'armed', 'Armed') + '<span class="muted">disarmed = does nothing</span>');
    h += f('Colour', `<input type="color" data-k="color" data-t="str" value="${esc(c.color || Model.colors[c.kind])}">${c.color ? '<button data-act="nocolor">Default</button>' : ''}`);
    h += f('Notes', `<textarea data-k="notes" data-t="str" placeholder="Shown large next to GO when this cue is standing by">${esc(c.notes)}</textarea>`, 'wide');
    if (c.kind !== 'memo') h += triggers(c);

    if (c.kind === 'sound') {
      h += '<div class="sec"></div>' + fileRow(c, 'sound');
      if (c.sound.duration) h += f('Length', `<span class="muted">${clock(c.sound.duration)}</span>`);
      h += f('Level', rng(c, 'sound.db', -60, 10, 1, 'db'));
      h += f('Speakers', sel(c, 'sound.route', [['both', 'Mains and monitors'], ['mains', 'Mains only'], ['mons', 'Monitors only']]));
      h += f('Fade in', num(c, 'sound.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'sound.fadeOut', { min: 0, unit: 's', ph: '0' }) + '<span class="muted">when stopped</span>');
      h += f('Start at', num(c, 'sound.start', { min: 0, unit: 's' })) + f('End at', num(c, 'sound.end', { min: 0, unit: 's', nullable: true, ph: 'end' }));
      h += f('Plays', num(c, 'sound.plays', { min: 0, step: 1 }) + '<span class="muted">0 = loop forever</span>');
      let m = f('Left / right', rng(c, 'sound.pan', -1, 1, 0.05, 'pan') + (c.sound.pan ? '<button data-act="centre">Centre</button>' : ''));
      m += f('Speed', rng(c, 'sound.rate', 0.5, 2, 0.05, 'rate'));
      m += f('', chk(c, 'sound.pitch', 'Pitch changes with speed') + '<span class="muted">off = same pitch</span>');
      m += f('Fade shape', sel(c, 'sound.shape', [['even', 'Even (steady in dB)'], ['smooth', 'Smooth S-curve'], ['linear', 'Straight line']]));
      m += f('Duck others', rng(c, 'sound.duck', -40, 0, 1, 'duck'));
      m += f('Duck over', num(c, 'sound.duckTime', { min: 0, unit: 's' }) + '<span class="muted">down and back up</span>');
      m += f('Fade out at end', num(c, 'sound.endFade', { min: 0, unit: 's' }) + '<span class="muted">0 = none; on the last play</span>');
      h += more('sound', 'More sound settings', m);
    }
    if (c.kind === 'video') h += visual(c, show);
    if (c.kind === 'fade') {
      const opts = [['', '(choose a cue)']].concat([...Model.walk(show.cues)].map(([x]) => x).filter(x => ['sound', 'video', 'group'].includes(x.kind) && x.id !== c.id).map(x => [x.id, (x.num ? x.num + ' ' : '') + Model.title(x, show)]));
      h += '<div class="sec"></div>' + f('Fade', sel(c, 'fade.target', opts));
      h += f('Duration', num(c, 'fade.duration', { min: 0, unit: 's' }));
      h += f('Curve', sel(c, 'fade.shape', [['smooth', 'S-curve (smooth start and end)'], ['even', 'Even (steady in dB)'], ['linear', 'Straight line']]));
      h += f('', chk(c, 'fade.stop', 'Stop it when the fade ends'));
      if (!c.fade.stop) {
        h += f('', chk(c, 'fade.changeSound', 'Fade the sound to'));
        if (c.fade.changeSound) h += f('Level', rng(c, 'fade.db', -60, 10, 1, 'db'));
        h += f('', chk(c, 'fade.changePicture', 'Fade the picture to'));
        if (c.fade.changePicture) h += f('Opacity', rng(c, 'fade.opacity', 0, 1, 0.01, 'pct'));
        h += f('', chk(c, 'fade.changeView', 'Move / zoom the picture to'));
        if (c.fade.changeView) h += f('Zoom', pct(c, 'fade.zoom', 0.25, 4, 0.01)) + f('Across', rng(c, 'fade.x', -1, 1, 0.01, 'off')) + f('Down', rng(c, 'fade.y', -1, 1, 0.01, 'off'));
      }
    }
    if (c.kind === 'wait') h += '<div class="sec"></div>' + f('Wait for', num(c, 'wait.duration', { min: 0, unit: 's' }));
    if (c.kind === 'group') {
      h += '<div class="sec"></div>' + f('Plays', sel(c, 'mode', [['all', 'Everything inside together'], ['playlist', 'One after another (playlist)'], ['random', 'One at random']]));
      if (c.mode === 'playlist') h += f('', chk(c, 'shuffle', 'Shuffle') + ' ' + chk(c, 'loopList', 'Loop until stopped'));
      h += `<p class="muted" style="margin-top:8px">${{
        all: 'Every cue inside starts together when this group fires. Use each one’s delay to stagger them.',
        playlist: 'Plays the cues inside in order, each when the one before is done.',
        random: 'Plays one cue inside, picked at random. Each plays once before any repeats: good for a set of door slams or phone rings.'
      }[c.mode || 'all']} Drag cues onto the middle of the group row to put them in.</p>`;
    }
    if (Model.control.includes(c.kind)) {
      const opts = [['', '(choose a cue)']].concat([...Model.walk(show.cues)].map(([x]) => x).filter(x => x.id !== c.id).map(x => [x.id, (x.num ? x.num + ' ' : '') + Model.title(x, show)]));
      h += '<div class="sec"></div>' + f('Target', sel(c, 'ctl.target', opts));
      if (c.kind === 'stop') h += f('Fade out over', num(c, 'ctl.fade', { min: 0, unit: 's', nullable: true, ph: 'its own' }));
      if (c.kind === 'arm') h += f('Does', sel(c, 'ctl.arm', [['true', 'Arm it'], ['false', 'Disarm it']], 'boolsel'));
      h += `<p class="muted" style="margin-top:8px">${{
        start: 'Starts the target without moving the standby. If the target is paused, it carries on instead.',
        stop: 'Stops the target, fading over its own fade-out time unless you set one here.',
        pause: 'Pauses the target where it is. A Start cue (or ▶ in Playing, or P) carries on.',
        devamp: 'Leaves a loop: a looping sound plays on to the end of its file; a looping movie finishes the pass it’s on. Good for vamps.',
        goto: 'Moves the standby to the target. Nothing plays until the next GO.',
        arm: 'Arms or disarms the target. A disarmed cue does nothing when it fires, but what follows it still happens.'
      }[c.kind]}</p>`;
    }
    if (c.kind === 'midi') {
      const m = c.midi, outs = Midi.outputs();
      h += '<div class="sec"></div>';
      h += f('Send to', Midi.ready ? sel(c, 'midi.port', [['', 'Default (' + (Midi.prefs.out || outs[0]?.name || 'none') + ')']].concat(outs.map(o => [o.name, o.name]))) : '<button data-act="midiAllow">Allow MIDI</button>');
      h += f('Message', sel(c, 'midi.type', [['pc', 'Program change (scene recall)'], ['cc', 'Controller (CC)'], ['note', 'Note on'], ['noteoff', 'Note off']]));
      h += f('Channel', num(c, 'midi.channel', { min: 1, max: 16, step: 1 }));
      h += f({ pc: 'Program', cc: 'Controller', note: 'Note', noteoff: 'Note' }[m.type], num(c, 'midi.a', { min: 0, max: 127, step: 1 }) + (m.type === 'pc' ? '<span class="muted">0–127 (some desks count from 1)</span>' : ''));
      if (m.type === 'cc' || m.type === 'note') h += f(m.type === 'cc' ? 'Value' : 'Velocity', num(c, 'midi.b', { min: 0, max: 127, step: 1 }));
      h += f('', '<button data-act="midiSettings">MIDI settings…</button>');
    }
    if (c.kind === 'mic') {
      const m = c.mic;
      h += '<div class="sec"></div>';
      h += f('Input', `<select data-k="mic.device" data-t="str"><option value="">Computer’s default input</option>${micList.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === m.device ? 'selected' : ''}>${esc(d.label || 'Input ' + d.deviceId.slice(0, 6))}</option>`).join('')}</select>${micList.some(d => d.label) ? '' : '<button data-act="micNames">Show names</button>'}`);
      h += f('Level', rng(c, 'mic.db', -60, 10, 1, 'db'));
      h += f('Speakers', sel(c, 'mic.route', [['both', 'Mains and monitors'], ['mains', 'Mains only'], ['mons', 'Monitors only']]));
      h += f('Left / right', rng(c, 'mic.pan', -1, 1, 0.05, 'pan'));
      h += f('Fade in', num(c, 'mic.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'mic.fadeOut', { min: 0, unit: 's' }) + '<span class="muted">when stopped</span>');
      h += `<p class="muted" style="margin-top:8px">Live sound from a microphone or line input, through the speakers until stopped. Watch for feedback. Chrome asks once to use the microphone.</p>`;
    }

    h += `<div class="acts"><button data-act="play">▶ Play this cue only</button><button data-act="dup">Duplicate</button><button data-act="up">↑</button><button data-act="down">↓</button>${top ? '' : '<button data-act="out">Out of group</button>'}<button data-act="del" class="danger">Delete</button></div></div>`;
    return h;
  }

  /* Triggers: hotkey, MIDI, time of day */
  let learning = null;
  function triggers(c) {
    let m = f('Hotkey', `<input data-hotkey value="${esc(c.hotkey ? Triggers.keyName(c.hotkey) : '')}" placeholder="click, then press a key" readonly style="width:150px">${c.hotkey ? '<button data-act="nokey">Clear</button>' : ''}`);
    m += f('MIDI', `<b style="font-weight:500">${learning === c.id ? 'Waiting for MIDI…' : esc(Midi.describe(c.midiIn))}</b><button data-act="learn">${learning === c.id ? 'Cancel' : 'Learn'}</button>${c.midiIn ? '<button data-act="nomidi">Clear</button>' : ''}`);
    m += f('Time of day', `<input type="time" step="1" data-k="clockAt" data-t="str" value="${esc(c.clockAt || '')}">${c.clockAt ? '<button data-act="noclock">Clear</button>' : ''}`);
    m += f('If already playing', sel(c, 'second', [['nothing', 'Do nothing'], ['stop', 'Stop it'], ['restart', 'Start it again']]));
    m += '<p class="muted">These start the cue without moving the standby, in Run or Edit mode.</p>';
    return more('trig', 'Triggers' + (c.hotkey || c.midiIn || c.clockAt ? ' ●' : ''), m);
  }
  let micList = [];
  const loadMics = () => Sound.inputs().then(l => { const was = JSON.stringify(micList.map(d => d.deviceId + d.label)); micList = l; if (JSON.stringify(l.map(d => d.deviceId + d.label)) !== was) UI.render(); });
  setTimeout(loadMics, 500);

  function visual(c, show) {
    const v = c.visual;
    const sfs = show.settings.surfaces;
    let h = '<div class="sec"></div>';
    h += f('Shows', sel(c, 'visual.content', [['media', 'Video or picture'], ['text', 'Text'], ['colour', 'Black or colour'], ['spot', 'Spotlight']]));
    h += f('On', sfs.length ? sel(c, 'visual.surface', [['', Model.surfaceLabel(show, sfs[0]) + ' (first)']].concat(sfs.slice(1).map(s => [s.id, Model.surfaceLabel(show, s)]))) : '<span class="muted">No boxes yet: open Projection</span>');
    if (v.content === 'media') {
      h += fileRow(c, 'visual');
      h += f('Fit', sel(c, 'visual.fit', [['fit', 'Fit (whole picture)'], ['fill', 'Fill (crop edges)'], ['stretch', 'Stretch']]));
      if (v.isMovie) {
        h += f('Speed', rng(c, 'visual.rate', 0.25, 2, 0.05, 'rate'));
        if (v.duration) h += f('Length', `<span class="muted">${clock(v.duration)}</span>`);
        h += f('Start at', num(c, 'visual.start', { min: 0, unit: 's' })) + f('End at', num(c, 'visual.end', { min: 0, unit: 's', nullable: true, ph: 'end' }));
        h += f('Plays', num(c, 'visual.plays', { min: 0, step: 1 }) + '<span class="muted">0 = loop forever</span>');
        h += f('Fade out at end', num(c, 'visual.endFade', { min: 0, unit: 's' }) + '<span class="muted">picture and sound</span>');
        h += f('At the end', sel(c, 'visual.atEnd', [['clear', 'Clear'], ['hold', 'Hold the last frame']]));
        h += f('Sound', chk(c, 'visual.playSound', 'Play the movie’s sound'));
        if (v.playSound) h += f('Level', rng(c, 'visual.db', -60, 10, 1, 'db')) + f('Speakers', sel(c, 'visual.route', [['mains', 'Mains only'], ['both', 'Mains and monitors'], ['mons', 'Monitors only']]));
      }
    }
    if (v.content === 'text') {
      h += f('Text', `<textarea data-k="visual.text" data-t="str">${esc(v.text)}</textarea>`, 'wide');
      h += f('Size', rng(c, 'visual.textSize', 0.02, 0.4, 0.005, 'pct'));
      h += f('Colour', col(c, 'visual.textColor'));
      h += f('Line up', sel(c, 'visual.align', [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']]));
      h += f('Background', `<label><input type="checkbox" data-act="bg" ${v.bg ? 'checked' : ''}> Fill behind</label>${v.bg ? col(c, 'visual.bg') : ''}`);
    }
    if (v.content === 'colour') h += f('Colour', col(c, 'visual.colour'));
    if (v.content === 'spot') {
      h += f('Across', rng(c, 'visual.spot.x', 0, 1, 0.01, 'pct')) + f('Down', rng(c, 'visual.spot.y', 0, 1, 0.01, 'pct'));
      h += f('Size', rng(c, 'visual.spot.size', 0.02, 1, 0.01, 'pct')) + f('Softness', rng(c, 'visual.spot.soft', 0, 1, 0.01, 'pct'));
      h += f('Move over', num(c, 'visual.spot.moveTime', { min: 0, unit: 's' }) + '<span class="muted">0 = stay still</span>');
      if (v.spot.moveTime > 0) {
        h += f('…to across', num(c, 'visual.spot.toX', { min: 0, max: 1, step: 0.01, nullable: true, ph: 'same' }));
        h += f('…to down', num(c, 'visual.spot.toY', { min: 0, max: 1, step: 0.01, nullable: true, ph: 'same' }));
        h += f('…to size', num(c, 'visual.spot.toSize', { min: 0.02, max: 1, step: 0.01, nullable: true, ph: 'same' }));
      }
    }
    if (v.content === 'media') {
      let m = f('Zoom', pct(c, 'visual.zoom', 0.25, 4, 0.01)) + f('Across', rng(c, 'visual.x', -1, 1, 0.01, 'off')) + f('Down', rng(c, 'visual.y', -1, 1, 0.01, 'off'));
      m += f('', '<button data-act="resetview">Reset position</button>');
      m += f('Slow zoom over', num(c, 'visual.drift.time', { min: 0, unit: 's' }) + '<span class="muted">0 = stay still</span>');
      if (v.drift.time > 0) {
        m += f('…to zoom', num(c, 'visual.drift.zoom', { min: 0.25, max: 4, step: 0.05, nullable: true, ph: 'same' }) + '<span class="muted">1 = 100%</span>');
        m += f('…to across', num(c, 'visual.drift.x', { min: -1, max: 1, step: 0.01, nullable: true, ph: 'same' }));
        m += f('…to down', num(c, 'visual.drift.y', { min: -1, max: 1, step: 0.01, nullable: true, ph: 'same' }));
      }
      m += f('Rotate', sel(c, 'visual.rotate', [['0', 'None'], ['90', '90° right'], ['180', '180°'], ['270', '90° left']], 'int'));
      m += f('Flip', chk(c, 'visual.flipH', 'Left–right') + ' ' + chk(c, 'visual.flipV', 'Upside down'));
      h += more('frame', 'Zoom, position and rotation', m);
      let k = f('Brightness', pct(c, 'visual.bright', 0, 2, 0.01)) + f('Contrast', pct(c, 'visual.contrast', 0, 2, 0.01)) + f('Colour', pct(c, 'visual.sat', 0, 2, 0.01));
      k += f('Tint', `<label><input type="checkbox" data-act="tint" ${v.tint ? 'checked' : ''}> Tint</label>${v.tint ? col(c, 'visual.tint') : ''}`);
      if (v.tint) k += f('Tint amount', pct(c, 'visual.tintAmt', 0, 1, 0.01));
      k += f('', '<button data-act="resetlook">Reset colour</button>');
      h += more('look', 'Brightness and colour', k);
    }
    h += '<div class="sec"></div>';
    h += f('Replaces', chk(c, 'visual.replace', 'Fade out what else is on this box') + '<span class="muted">over the fade in</span>');
    h += f('Opacity', rng(c, 'visual.opacity', 0, 1, 0.01, 'pct'));
    h += f('Fade in', num(c, 'visual.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'visual.fadeOut', { min: 0, unit: 's' }) + '<span class="muted">when stopped</span>');
    h += f('Clear after', num(c, 'visual.clearAfter', { min: 0, unit: 's' }) + '<span class="muted">0 = stays up</span>');
    return h;
  }

  // Changing one of these redraws the inspector (other fields appear or go)
  const RESHAPE = ['mode', 'midi.type', 'fade.changeView', 'armed', 'visual.drift.time', 'after', 'visual.content', 'visual.playSound', 'fade.stop', 'fade.changeSound', 'fade.changePicture', 'visual.spot.moveTime'];

  function wire(root, c) {
    let snapped = false;
    root.addEventListener('focusin', e => { if (e.target.dataset.k && !snapped) { UI.snapshot(); snapped = true; } });
    root.addEventListener('pointerdown', e => { if (e.target.dataset?.k && !snapped) { UI.snapshot(); snapped = true; } });
    const onInput = e => {
      const el = e.target, k = el.dataset.k; if (!k) return;
      let v;
      switch (el.dataset.t) {
        case 'num': v = el.value === '' ? 0 : parseFloat(el.value); if (!isFinite(v)) return; break;
        case 'nnum': v = el.value === '' ? null : parseFloat(el.value); if (v !== null && !isFinite(v)) return; break;
        case 'bool': v = el.checked; break;
        case 'int': v = parseInt(el.value, 10) || 0; break;
        case 'boolsel': v = el.value === 'true'; break;
        default: v = el.value;
      }
      if (k === 'visual.surface' && v === '') v = null;
      if (k === 'fade.target' && v === '') v = null;
      if (k === 'clock' && v === '') v = null;
      if (k === 'ctl.target' && v === '') v = null;
      if (k === 'mic.device') c.mic.deviceName = v ? el.selectedOptions[0].textContent : '';
      if (k === 'midi.channel') v = clamp(Math.round(v) || 1, 1, 16);
      if (k === 'midi.a' || k === 'midi.b') v = clamp(Math.round(v) || 0, 0, 127);
      if (k.endsWith('plays')) v = Math.max(0, Math.round(v));
      set(c, k, v);
      if (el.dataset.fmt) el.nextElementSibling.textContent = fmtVal(v, el.dataset.fmt);
      liveApply(c, k);
      const reshape = RESHAPE.includes(k);
      UI.changed(reshape);
    };
    root.addEventListener('input', e => { if (e.target.type !== 'checkbox' && e.target.tagName !== 'SELECT') onInput(e); });
    root.addEventListener('change', e => { if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') onInput(e); });
    // Hotkey: click the box, press a key
    root.addEventListener('keydown', e => {
      const hk = e.target.closest('[data-hotkey]'); if (!hk) return;
      if (e.key === 'Tab') return;
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'Delete') { UI.snapshot(); c.hotkey = ''; return UI.changed(true); }
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return toast('Use a single letter, number or symbol key.');
      const k = e.key.toLowerCase();
      if (Triggers.RESERVED.has(k)) return toast(`${Triggers.keyName(k)} is already used by Standby AV. Pick another key.`);
      const other = [...Model.walk(UI.show.cues)].map(([x]) => x).find(x => x.hotkey === k && x.id !== c.id);
      UI.snapshot(); c.hotkey = k; UI.changed(true);
      if (other) toast(`${Triggers.keyName(k)} also starts ${other.num || ''} ${Model.title(other, UI.show)}. Both will start.`, 4000);
    }, true);
    root.addEventListener('toggle', e => {
      const d = e.target; if (!d.dataset?.sec) return;
      if (d.open) openSecs.add(d.dataset.sec); else openSecs.delete(d.dataset.sec);
      localStorage.setItem('sav-insp-open', JSON.stringify([...openSecs]));
    }, true);
    root.addEventListener('click', e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const a = b.dataset.act;
      if (a === 'file') return UI.chooseFile(c.id);
      if (a === 'play') return Engine.playOnly(c.id);
      if (a === 'dup') return UI.duplicate(c.id);
      if (a === 'del') return UI.deleteCue(c.id);
      if (a === 'up') return UI.nudge(c.id, -1);
      if (a === 'down') return UI.nudge(c.id, 1);
      if (a === 'out') return UI.outOfGroup(c.id);
      if (a === 'nocolor') { UI.snapshot(); c.color = null; return UI.changed(true); }
      if (a === 'nokey') { UI.snapshot(); c.hotkey = ''; return UI.changed(true); }
      if (a === 'noclock') { UI.snapshot(); c.clockAt = ''; return UI.changed(true); }
      if (a === 'nomidi') { UI.snapshot(); c.midiIn = null; return UI.changed(true); }
      if (a === 'learn') {
        if (learning === c.id) { learning = null; Midi.cancelLearn(); return UI.render(); }
        learning = c.id;
        Midi.learn(m => { learning = null; UI.snapshot(); c.midiIn = { type: m.type === 'noteoff' ? 'note' : m.type, channel: m.channel, a: m.a }; UI.changed(true); });
        return UI.render();
      }
      if (a === 'midiAllow') return Midi.enable().then(() => UI.render());
      if (a === 'midiSettings') return UI.openMidi();
      if (a === 'micNames') return Sound.unlockNames().then(loadMics);
      if (a === 'centre') { UI.snapshot(); c.sound.pan = 0; liveApply(c, 'sound.pan'); return UI.changed(true); }
      if (a === 'resetview') { UI.snapshot(); Object.assign(c.visual, { zoom: 1, x: 0, y: 0, rotate: 0, flipH: false, flipV: false }); liveApply(c, 'visual.zoom'); return UI.changed(true); }
      if (a === 'resetlook') { UI.snapshot(); Object.assign(c.visual, { bright: 1, contrast: 1, sat: 1, tint: null }); return UI.changed(true); }
      if (a === 'tint') { UI.snapshot(); c.visual.tint = b.checked ? '#3060FF' : null; return UI.changed(true); }
      if (a === 'bg') { UI.snapshot(); c.visual.bg = b.checked ? '#000000' : null; return UI.changed(true); }
    });
  }

  /** While a cue is playing, level and picture changes are heard and seen at once. */
  function liveApply(c, k) {
    for (const r of Engine.runs) {
      if (!r.alive || r.cue !== c || r.stopping) continue;
      if (k === 'sound.db' && r.snd) Sound.fadeTo(r.snd, c.sound.db, 0.05);
      if (k === 'visual.db' && r.snd) Sound.fadeTo(r.snd, c.visual.db, 0.05);
      if (k === 'sound.pan' && r.snd) Sound.setPan(r.snd, c.sound.pan);
      if (k === 'mic.pan' && r.snd) Sound.setPan(r.snd, c.mic.pan);
      if (k === 'mic.db' && r.snd) Sound.fadeTo(r.snd, c.mic.db, 0.05);
      if ((k === 'sound.rate' || k === 'sound.pitch') && r.snd) Sound.setRate(r.snd, c.sound.rate, c.sound.pitch);
      if (k === 'sound.shape' && r.snd) r.snd.shape = c.sound.shape;
      if (k === 'visual.rate' && r.vis) {   // keep the movie where it is, carry on at the new speed
        const old = r.vis.rate || 1, el = (now() - r.vis.mediaT0) * old;
        r.vis.mediaT0 = now() - el / (c.visual.rate || 1);
        if (r.snd) Sound.setRate(r.snd, c.visual.rate, false);
      }
      if (r.vis) r.vis.rate = c.visual.rate || 1;
      if (/^visual\.(zoom|x|y)$/.test(k) && r.vis && !r.vis.drift) r.vis.view = { zoom: c.visual.zoom, x: c.visual.x, y: c.visual.y };
      if (k === 'visual.opacity' && r.vis && !r.vis.fade) r.vis.opacity = c.visual.opacity;
      if (k.startsWith('visual.spot.') && r.vis && !r.vis.move) r.vis.spot = { x: c.visual.spot.x, y: c.visual.spot.y, size: c.visual.spot.size };
    }
    if (k === 'color' && c.color === Model.colors[c.kind]) c.color = null;
  }

  return { html, wire };
})();
