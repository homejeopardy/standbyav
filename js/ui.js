/* Standby AV: the operator screen. Start screen, cue list, standby and GO, the playing list,
   the inspector, keyboard, adding cues from files, autosave and undo. */
'use strict';

const UI = (() => {
  let show = null;
  let mode = 'run';
  let sel = null;                 // selected cue id (edit mode): the one the settings show
  let selSet = new Set();         // every selected cue (shift- and ⌘-click); always includes sel
  let openGroups = new Set();     // groups shown open in the list (groups start collapsed)
  let clip = null;                // copied cues (JSON)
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
      const b = await Extras.openBackup(f).catch(err => { console.warn(err); return 'bad'; });
      if (b === 'bad') return toast('That backup file is damaged or incomplete.', 5000);
      if (b) { await Store.putShow(Model.migrate(b)); openShow(b); toast('Opened the backup, with its sound and video files.', 4000); return; }
      const s = JSON.parse(await f.text());
      if (!Array.isArray(s.cues) && !Array.isArray(s.lists)) throw 0;
      s.id = s.id || uid(); s.modified = Date.now();
      await Store.putShow(Model.migrate(s)); openShow(s);
      toast('Imported. Its sound and video files still need adding, or open it from GitHub instead.', 5000);
    } catch (err) { toast('That isn’t a Standby AV show file.'); }
  };
  $('#openGitHub').onclick = () => GH.openDialog('open');

  async function openShow(s) {
    if (!s) return;
    show = Model.migrate(s);
    undo = []; redo = []; sel = null; selSet = new Set(); openGroups = new Set();
    $('#start').hidden = true; $('#app').hidden = false;
    $('#showName').value = show.name;
    mode = 'edit';
    Engine.load(show);
    Clock.load();
    await checkMissing();
    render();
    Store.persist();
    Projection.loadScreens(false).then(() => render());
    Triggers.rearm(); if (typeof TC !== 'undefined') TC.apply();
  }

  async function checkMissing() {
    missing = new Set();
    for (const [c] of Model.all(show)) {
      const f = c.sound?.file || c.midifile?.file || (c.visual?.content === 'media' ? c.visual.file : null);
      if (f && !(await Store.hasMedia(f))) missing.add(f);
    }
  }
  const fileOf = c => c.kind === 'sound' ? c.sound.file : c.kind === 'midifile' ? c.midifile.file : (c.kind === 'video' && c.visual.content === 'media') ? c.visual.file : null;
  const isMissing = c => { const f = fileOf(c); return c.kind === 'sound' || c.kind === 'midifile' || (c.kind === 'video' && c.visual.content === 'media') ? (!f || missing.has(f)) : false; };

  /* ---------- editing, undo, saving ---------- */

  function snapshot() { undo.push(JSON.stringify({ lists: show.lists, settings: show.settings, name: show.name })); if (undo.length > 60) undo.shift(); redo = []; }
  function restore(json) { const o = JSON.parse(json); show.lists = o.lists; show._li = clamp(show._li, 0, show.lists.length - 1); show.settings = o.settings; show.name = o.name; $('#showName').value = show.name; changed(true); }
  function doUndo() { if (!undo.length) return toast('Nothing to undo'); redo.push(JSON.stringify({ lists: show.lists, settings: show.settings, name: show.name })); restore(undo.pop()); }
  function doRedo() { if (!redo.length) return; undo.push(JSON.stringify({ lists: show.lists, settings: show.settings, name: show.name })); restore(redo.pop()); }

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
    const step = show?.settings.defaults?.numStep || 1;
    return String((Math.floor(m / step) + 1) * step);
  }
  /** Where a new cue goes: after the selected cue, else at the end. */
  function insertCue(c) {
    let list = show.cues, at = list.length;
    if (sel && Model.find(show, sel)) {
      const s = Model.find(show, sel);
      list = Model.listOf(show, sel); at = list.findIndex(x => x.id === sel) + 1;
    }
    if (list === show.cues && !c.num) c.num = nextNum(show.lists.flatMap(l => l.cues));
    // the show's defaults for new cues (Settings)
    const d = show.settings.defaults;
    if (d && c.kind === 'sound') Object.assign(c.sound, { db: d.soundDb, fadeIn: d.soundFadeIn, fadeOut: d.soundFadeOut });
    if (d && c.kind === 'video') Object.assign(c.visual, { fadeIn: d.picFadeIn, fadeOut: d.picFadeOut });
    list.splice(at, 0, c);
    sel = c.id;
    return c;
  }

  function addCue(kind) {
    if (kind === 'sound') { pendingAdd = 'sound'; pickFiles('audio/*,.wav,.aif,.aiff,.mp3,.m4a,.flac'); return; }
    if (kind === 'video-media') { pendingAdd = 'video'; pickFiles('video/*,image/*,.mov,.mp4,.m4v'); return; }
    if (kind === 'midifile') { pendingAdd = 'midifile'; pickFiles('.mid,.midi,audio/midi'); return; }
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
    if (/\.midi?$/i.test(file.name)) {   // a MIDI file: kept like any other file, timed by reading it
      const m = await Store.addMedia(file); missing.delete(m.id);
      let duration = null; try { duration = Midi.parseFile(await file.arrayBuffer()).duration; } catch (e) { return null; }
      return { kind: 'midi', id: m.id, name: file.name, size: m.size, duration };
    }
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
      if (info.kind === 'midi') {
        c = Model.newCue('midifile');
        Object.assign(c.midifile, { file: info.id, fileName: info.name, duration: info.duration });
      } else if (info.kind === 'audio') {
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
    if (!info) return toast('That isn’t a sound, video, picture or MIDI file.');
    snapshot();
    if (c.kind === 'midifile') {
      if (info.kind !== 'midi') return toast('A MIDI file cue needs a .mid file.');
      Object.assign(c.midifile, { file: info.id, fileName: info.name, duration: info.duration });
    } else if (c.kind === 'sound') {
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
  /* ---------- what the list shows ---------- */
  /** Cues in list order, skipping the insides of collapsed groups. Yields [cue, parent, depth]. */
  function* visible(list, parent = null, depth = 0) {
    for (const c of list) { yield [c, parent, depth]; if (c.children && openGroups.has(c.id)) yield* visible(c.children, c, depth + 1); }
  }
  const visibleIds = () => [...visible(show.cues)].map(([c]) => c.id);
  /** Keeps the selection sensible: sel is always selected, its groups are open, gone cues drop out. */
  function syncSel() {
    if (sel && !Model.find(show, sel)) sel = null;
    for (const id of [...selSet]) if (!Model.find(show, id) || Model.listIndexOf(show, id) !== show._li) selSet.delete(id);
    if (!sel) selSet.clear();
    else if (!selSet.has(sel)) selSet = new Set([sel]);
    if (sel) for (let p = Model.parentOf(show, sel); p; p = Model.parentOf(show, p.id)) openGroups.add(p.id);
  }
  /** Why a cue can't do its job, or '' if it's fine (the ⚠ in the status column). */
  function brokenWhy(c) {
    if (isMissing(c)) return fileOf(c) ? 'Its file isn’t in this browser' : 'No file chosen';
    if ((c.kind === 'fade' && !c.fade.target) || (Model.control.includes(c.kind) && !c.ctl.target)) return 'No target cue';
    const t = c.fade?.target || c.ctl?.target;
    if (t && !Model.find(show, t)) return 'Its target cue was deleted';
    return '';
  }
  const brokenCount = () => [...Model.all(show)].filter(([c]) => brokenWhy(c)).length;
  /** Columns: which are hidden is kept in this browser. */
  const COLS = [['tg', 'Target'], ['d', 'Pre-wait'], ['len', 'Action'], ['then', 'Post-wait'], ['cn', 'Continue']];
  const hiddenCols = new Set(JSON.parse(localStorage.getItem('sav-cols') || '[]'));
  function setCol(k, on) { if (on) hiddenCols.delete(k); else hiddenCols.add(k); localStorage.setItem('sav-cols', JSON.stringify([...hiddenCols])); renderList(); }
  function toggleGroup(id, open) {
    const g = Model.find(show, id); if (!g || g.kind !== 'group') return;
    open = open ?? !openGroups.has(id);
    if (open) openGroups.add(id);
    else {
      openGroups.delete(id);
      // the selection moves out of a group that closes over it
      for (const x of [...selSet]) if ([...Model.walk(g.children)].some(([y]) => y.id === x)) selSet.delete(x);
      if (sel && [...Model.walk(g.children)].some(([y]) => y.id === sel)) { sel = id; selSet.add(id); }
    }
    render();
  }

  /** The Target column: the cue a fade or transport cue acts on, or the file a cue plays. */
  function targetText(c) {
    const id = c.fade?.target || c.ctl?.target;
    if (id) { const t = Model.find(show, id); return t ? (t.num || Model.title(t, show)) : '?'; }
    if (c.kind === 'fade' || Model.control.includes(c.kind)) return '?';
    if (c.kind === 'sound') return c.sound.fileName || '';
    if (c.kind === 'video') return c.visual.content === 'media' ? c.visual.fileName || '' : c.visual.content === 'camera' ? c.visual.camName || 'camera' : '';
    if (c.kind === 'mic') return c.mic.deviceName || 'input';
    return '';
  }
  function lenText(c) { const l = Model.length(c); return typeof l === 'number' ? clock(l) : (l || ''); }

  function renderList() {
    if (!show) return;
    const running = new Set(Engine.runs.filter(r => r.alive).map(r => r.cue.id));
    const tabs = show.lists.length > 1 || mode === 'edit'
      ? `<div class="ltabs" role="tablist">${show.lists.map((l, i) => `<button role="tab" data-list="${i}" class="${i === show._li ? 'on' : ''}" title="${i === show._li && mode === 'edit' ? 'Double-click to rename' : 'Show this cue list'}">${esc(l.name)}${Engine.runs.some(r => r.alive && Model.listIndexOf(show, r.cue.id) === i) ? ' <i class="dot ok"></i>' : ''}</button>`).join('')}${mode === 'edit' ? `<button data-list="new" title="Add a cue list">+</button>${show.lists.length > 1 ? '<button data-list="del" class="ldel" title="Delete this cue list">Delete list</button>' : ''}` : ''}</div>` : '';
    let html = tabs + '<div class="lhead"><span></span><span></span><span></span><span>Number</span><span></span><span>Name</span><span class="tg">Target</span><span class="d">Pre-wait</span><span class="len">Action</span><span class="then">Post-wait</span><span class="cn" title="Continue"></span></div>';
    if (!show.cues.length) html += `<div class="empty"><b>No cues yet.</b><br>Drop sound, video or picture files here, or click a cue type in the toolbar.</div>`;
    syncSel();
    listEl.className = 'list ' + [...hiddenCols].map(k => 'hide-' + k).join(' ');
    for (const [c, parent, depth] of visible(show.cues)) {
      const isTop = !parent;
      const paused = Engine.runs.some(r => r.alive && r.paused && r.cue.id === c.id), broken = brokenWhy(c);
      const cls = ['row', c.armed === false ? 'disarmed' : '', paused ? 'paused' : '', isTop ? '' : 'child', c.id === Engine.standby ? 'standby' : '', mode === 'edit' && selSet.has(c.id) ? 'sel' : '', running.has(c.id) ? 'running' : '', c.color ? 'tinted' : ''].join(' ');
      const col = c.color || Model.colors[c.kind];
      const st = broken ? `<span class="st bad" title="${esc(broken)}">⚠</span>` : paused ? '<span class="st" title="Paused">❙❙</span>' : running.has(c.id) ? '<span class="st run" title="Playing">▶</span>' : '<span class="st"></span>';
      const tw = c.kind === 'group' ? `<span class="tw" data-tw title="${openGroups.has(c.id) ? 'Collapse' : 'Expand'} (← →)">${openGroups.has(c.id) ? '▾' : '▸'}</span>` : '';
      html += `<div class="${cls}" data-id="${c.id}" draggable="${mode === 'edit'}"${c.color ? ` style="--tint:${esc(c.color)}"` : ''}>
        <span class="mark">${c.id === Engine.standby ? '▶' : ''}</span>${st}<span class="k" style="background:${col}"></span>
        <span class="num">${esc(c.num)}</span><span class="ic" title="${Model.kinds[c.kind].label}">${Model.kinds[c.kind].icon}</span>
        <span class="nm" style="padding-left:${depth * 18}px">${tw}${c.kind === 'group' && !openGroups.has(c.id) && c.children.length ? '' : ''}${c.flag ? '<span class="flag" title="Flagged for later">⚑</span>' : ''}${esc(Model.title(c, show))}${monOnly(c) ? '<span class="tag" title="Plays only on the monitors">MONITORS</span>' : ''}${c.armed === false ? '<span class="tag off" title="Disarmed: does nothing when it fires">DISARMED</span>' : ''}${c.hotkey ? `<span class="tag key" title="Hotkey">${esc(Triggers.keyName(c.hotkey))}</span>` : ''}${c.midiIn ? '<span class="tag key" title="MIDI trigger: ' + esc(Midi.describe(c.midiIn)) + '">MIDI</span>' : ''}${c.clockAt ? `<span class="tag key" title="Starts by itself at this time of day">${esc(c.clockAt)}</span>` : ''}${c.kind === 'group' && !openGroups.has(c.id) ? `<span class="gcount">${c.children.length} inside</span>` : ''}${isMissing(c) ? '<span class="miss">missing file</span>' : ''}</span>
        <span class="tg">${esc(targetText(c))}</span>
        <span class="d">${c.delay > 0 ? clock(c.delay) : ''}</span><span class="len">${running.has(c.id) ? (Engine.runs.some(r => r.alive && r.paused && r.cue.id === c.id) ? 'paused' : '') : esc(lenText(c))}</span>
        <span class="then">${isTop && c.after === 'auto' ? clock(c.autoTime || 0) : ''}</span>
        <span class="cn" title="${isTop && c.after === 'auto' ? 'Starts the next cue after the post-wait' : isTop && c.after === 'follow' ? 'Starts the next cue when this one is done' : ''}">${isTop && c.after === 'auto' ? '↓' : isTop && c.after === 'follow' ? '⤓' : ''}</span><i class="prog" style="width:0"></i></div>`;
    }
    listEl.innerHTML = html;
  }

  listEl.addEventListener('click', async e => {
    const tab = e.target.closest('[data-list]');
    if (tab) {
      const v = tab.dataset.list;
      if (v === 'new') { snapshot(); show.lists.push({ id: uid(), name: 'Cue list ' + (show.lists.length + 1), cues: [] }); Engine.setList(show.lists.length - 1); sel = null; return changed(); }
      if (v === 'del') {
        const l = show.lists[show._li];
        if (Engine.runs.some(r => r.alive && Model.listIndexOf(show, r.cue.id) === show._li)) return toast('Stop the cues playing from this list first.');
        if (l.cues.length && !(await confirmBox(`Delete the cue list “${l.name}” and its ${l.cues.length} cue${l.cues.length === 1 ? '' : 's'}? (Undo brings it back.)`))) return;
        snapshot(); const gone = show._li; show._li = 0; show.lists.splice(gone, 1); Engine.load(show); sel = null; return changed();
      }
      Engine.setList(+v); sel = null; return render();
    }
    const row = e.target.closest('.row'); if (!row) return;
    const id = row.dataset.id;
    if (e.target.closest('[data-tw]')) return toggleGroup(id);
    if (mode === 'run') { const top = topOf(id); Engine.standby = top; }
    else if (e.metaKey || e.ctrlKey) {   // add to or take out of the selection
      if (selSet.has(id) && selSet.size > 1) { selSet.delete(id); if (sel === id) sel = [...selSet].pop(); }
      else { selSet.add(id); sel = id; }
    } else if (e.shiftKey && sel) {      // everything between
      const ids = visibleIds(), a = ids.indexOf(sel), b = ids.indexOf(id);
      if (a >= 0 && b >= 0) { selSet = new Set(ids.slice(Math.min(a, b), Math.max(a, b) + 1)); sel = id; }
    } else { sel = id; selSet = new Set([id]); }
    render();
  });
  // Right-click the column titles to show or hide columns
  listEl.addEventListener('contextmenu', e => {
    if (!e.target.closest('.lhead')) return;
    e.preventDefault();
    let m = $('#colMenu');
    if (!m) { m = document.createElement('div'); m.id = 'colMenu'; m.className = 'ctxmenu'; document.body.appendChild(m); }
    m.innerHTML = '<b>Columns</b>' + COLS.map(([k, l]) => `<label><input type="checkbox" data-col="${k}" ${hiddenCols.has(k) ? '' : 'checked'}> ${l}</label>`).join('');
    m.style.left = e.clientX + 'px'; m.style.top = e.clientY + 'px'; m.hidden = false;
    m.onchange = ev => setCol(ev.target.dataset.col, ev.target.checked);
    setTimeout(() => document.addEventListener('pointerdown', function off(ev) { if (!m.contains(ev.target)) { m.hidden = true; document.removeEventListener('pointerdown', off); } }), 0);
  });
  listEl.addEventListener('dblclick', e => {
    const tab = e.target.closest('[data-list]');
    if (tab && mode === 'edit' && +tab.dataset.list === show._li) {
      const l = show.lists[show._li];
      const inp = document.createElement('input'); inp.value = l.name; inp.className = 'lrename'; inp.setAttribute('aria-label', 'Cue list name');
      tab.replaceWith(inp); inp.focus(); inp.select();
      const done = ok => { if (ok && inp.value.trim() && inp.value.trim() !== l.name) { snapshot(); l.name = inp.value.trim(); changed(false); } else renderList(); };
      inp.onkeydown = ev => { if (ev.key === 'Enter') inp.blur(); if (ev.key === 'Escape') { inp.onblur = null; done(false); } };
      inp.onblur = () => done(true);
      return;
    }
  });
  listEl.addEventListener('dblclick', e => {
    const row = e.target.closest('.row'); if (!row) return;
    if (mode === 'run') { sel = row.dataset.id; setMode('edit'); return; }
    const cell = e.target.closest('.num,.nm,.d,.then'); if (!cell || e.target.closest('[data-tw]')) return;
    editCell(Model.find(show, row.dataset.id), cell);
  });
  /* Edit in the list: double-click a number, name, pre-wait or post-wait. Enter keeps it, Esc doesn't. */
  function editCell(c, cell) {
    if (!c) return;
    const which = cell.classList.contains('num') ? 'num' : cell.classList.contains('nm') ? 'name' : cell.classList.contains('d') ? 'delay' : 'post';
    if (which === 'post' && Model.parentOf(show, c.id)) return toast('Only top-level cues have a post-wait.');
    const inp = document.createElement('input');
    inp.className = 'cellin';
    inp.value = which === 'num' ? c.num : which === 'name' ? c.name : which === 'delay' ? (c.delay ? clock(c.delay) : '') : (c.after === 'auto' ? clock(c.autoTime || 0) : '');
    inp.placeholder = which === 'name' ? Model.title(Object.assign({}, c, { name: '' }), show) : which === 'num' ? '' : '0:00';
    cell.textContent = ''; cell.appendChild(inp); inp.focus(); inp.select();
    let done = false;
    const finish = ok => {
      if (done) return; done = true;
      if (!ok) return renderList();
      const v = inp.value.trim();
      if (which === 'num' && v && v !== c.num && [...Model.all(show)].some(([x]) => x.num === v && x.id !== c.id)) { toast('Cue ' + v + ' already exists.'); return renderList(); }
      const t = which === 'delay' || which === 'post' ? parseTime(v) : null;
      if ((which === 'delay' || which === 'post') && t == null) { toast('Type a time like 1:30 or 4.5'); return renderList(); }
      snapshot();
      if (which === 'num') c.num = v;
      if (which === 'name') c.name = v;
      if (which === 'delay') c.delay = t;
      if (which === 'post') { if (v === '') c.after = 'go'; else { c.after = 'auto'; c.autoTime = t; } }
      changed();
    };
    inp.onkeydown = ev => { ev.stopPropagation(); if (ev.key === 'Enter') finish(true); if (ev.key === 'Escape') finish(false); if (ev.key === 'Tab') { ev.preventDefault(); finish(true); } };
    inp.onblur = () => finish(true);
    inp.ondblclick = ev => ev.stopPropagation();
  }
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
    $('.sblab').textContent = Engine.standbyGone ? 'GONE · CHOOSE THE NEXT CUE' : 'STANDING BY';
    $('#go').disabled = !c;
    const n = [...Model.all(show)].length;
    const nb = brokenCount();
    $('#cueCount').innerHTML = n + ' cue' + (n === 1 ? '' : 's') + (show.lists.length > 1 ? ' in ' + show.lists.length + ' lists' : '') + (nb ? ` · <span class="warn">⚠ ${nb} broken</span>` : '');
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
    const body = $('#sideBody'), ins = $('#inspector');
    const c = sel && Model.find(show, sel);
    $('.work').classList.toggle('noinsp', mode !== 'edit');
    syncSel();
    const many = mode === 'edit' && selSet.size > 1;
    ins.innerHTML = mode !== 'edit' ? '' : many ? multiHtml() : c ? Inspector.html(c) : '<div class="iempty">Select a cue to see its settings. Shift-click or ⌘-click to select several.</div>';
    ins.querySelectorAll('[data-some]').forEach(x => x.indeterminate = true);
    if (c && mode === 'edit' && !many) Inspector.wire(ins.querySelector('.insp'), c);
    body.innerHTML = '<div class="h">ACTIVE CUES</div><div id="playList"></div>'
      + '<div class="h clockh">SHOW CLOCK <button data-clock="edit" title="Name and order the sections">Sections…</button></div><div id="clockBox"></div>';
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
      else if (r && e.target.closest('[data-x]')) { snapshot(); const [gone] = list.splice(+r.dataset.i, 1); for (const [c] of Model.all(show)) if (c.clock === gone.id) c.clock = null; }
      else return;
      changed(false); draw(); clockSig = ''; renderClock();
    };
    draw();
    dlg.showModal();
  }

  /** Active cues: everything playing or waiting, groups left out (their cues are listed). */
  const activeRuns = () => Engine.runs.filter(r => r.alive && r.cue.kind !== 'group' && !(r.cue.kind === 'fade' && r.state === 'run' && false));
  const canSeek = r => (r.cue.kind === 'sound' || (r.cue.kind === 'video' && r.cue.visual.isMovie)) && Engine.timing(r).total > 0;
  $('#sideBody').addEventListener('pointerdown', e => {
    const bar = e.target.closest('.play .bar.seek'); if (!bar) return;
    const r = Engine.runs.find(x => String(x.iid) === bar.closest('.play').dataset.iid); if (!r) return;
    e.preventDefault(); try { bar.setPointerCapture(e.pointerId); } catch (err) { }
    const to = ev => { const b = bar.getBoundingClientRect(), t = Engine.timing(r); if (t.total) Engine.seek(r, clamp((ev.clientX - b.left) / b.width, 0, 0.999) * t.total); };
    to(e);
    bar.onpointermove = to;
    bar.onpointerup = bar.onpointercancel = () => { bar.onpointermove = null; };
  });
  function renderPlaying() {
    const box = $('#playList'); if (!box) return;
    const list = activeRuns();
    box.innerHTML = list.length ? list.map(r => `<div class="play" data-iid="${r.iid}"><span class="pn"><i class="sw" style="background:${r.cue.color || Model.colors[r.cue.kind]}"></i>${esc(r.cue.num)} ${esc(Model.title(r.cue, show))}${r.error ? ' <span class="warn">(' + r.error + ')</span>' : ''}</span><button data-pp title="${r.paused ? 'Carry on' : 'Pause'}">${r.paused ? '▶' : '❙❙'}</button><button data-stop title="Stop this cue">■</button>
      <div class="bar ${canSeek(r) ? 'seek' : ''}" title="${canSeek(r) ? 'Drag to jump through it' : ''}"><i></i></div><span class="te"></span><span class="t"></span></div>`).join('')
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
        el.querySelector('.te').textContent = t.label === 'delay' ? 'pre-wait' : clock(t.elapsed);
        el.querySelector('.t').textContent = (t.paused ? 'paused · ' : '') + (t.live ? 'live' : t.label === 'delay' ? '−' + clock(t.total - t.elapsed) : t.total ? '−' + clock(Math.max(0, t.total - t.elapsed)) : t.loop ? 'loop' : t.up ? 'on screen' : '');
        el.querySelector('.bar i').style.width = t.total ? clamp(t.elapsed / t.total * 100, 0, 100) + '%' : '0';
      }
      for (const row of $$('.row.running', listEl)) {
        const r = Engine.runs.find(x => x.alive && x.cue.id === row.dataset.id); if (!r) continue;
        const t = Engine.timing(r);
        row.querySelector('.prog').style.width = t.total ? clamp(t.elapsed / t.total * 100, 0, 100) + '%' : '100%';
        row.querySelector('.len').textContent = t.paused ? 'paused' : t.label === 'delay' ? 'wait ' + clock(t.total - t.elapsed) : t.total ? clock(Math.max(0, t.total - t.elapsed)) : t.up ? 'on' : clock(t.elapsed);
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
    else $('#outStatus').innerHTML = `<span class="dot${Sound.channels < 4 ? ' warn' : ''}"></span>${esc(dev)} · ${Sound.channels < 4 ? (Sound.channels + (Sound.channels === 1 ? ' output' : ' outputs') + ': monitors are silent') : 'mains 1–2, monitors 3–4' + (Sound.channels > 4 ? ' · ' + Sound.channels + ' outputs' : '')}`;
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
      if (!show) return;
      renderList(); renderStandby();
      const pl = $('#playList');
      const ids = activeRuns().map(r => r.iid + (r.paused ? 'p' : '')).join();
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
  $('#addMenu').addEventListener('click', e => { const b = e.target.closest('[data-add]'); if (b) addCue(b.dataset.add); });
  // the line between the cue list and the settings: drag to resize (kept in this browser)
  const work = $('.work');
  const setInspH = h => { h = clamp(h, 120, innerHeight * 0.7); work.style.setProperty('--insp', h + 'px'); localStorage.setItem('sav-insp-h', Math.round(h)); };
  setInspH(+localStorage.getItem('sav-insp-h') || 290);
  $('#split').addEventListener('pointerdown', e => {
    const y0 = e.clientY, h0 = $('#inspector').getBoundingClientRect().height;
    const mv = ev => setInspH(h0 + (y0 - ev.clientY));
    const upf = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', upf); };
    addEventListener('pointermove', mv); addEventListener('pointerup', upf); e.preventDefault();
  });

  /* ---------- cue actions (from the inspector and keys) ---------- */

  /* ---------- which projectors a video cue shows on ---------- */
  /** Tick boxes for one or more video cues. `act` is the data- attribute's value the inspector listens for. */
  function boxTicks(cues, act) {
    const sfs = show.settings.surfaces, on = cues.map(c => new Set(Projection.surfacesOf(c.visual).map(s => s.id)));
    return `<div class="boxticks">${sfs.map(s => {
      const n = on.filter(x => x.has(s.id)).length;
      return `<label><input type="checkbox" data-act="${act}" data-id="${s.id}" ${n === cues.length ? 'checked' : ''} ${n && n < cues.length ? 'data-some' : ''}> ${esc(Model.surfaceLabel(show, s))}${n && n < cues.length ? ` <span class="muted">(${n} of ${cues.length})</span>` : ''}</label>`;
    }).join('')}<button data-act="${act}" data-id="all" ${on.every(x => x.size === sfs.length) ? 'disabled' : ''}>All screens</button></div>`;
  }
  /** Turns a box ('all' = every box) on or off for these cues. A cue always keeps at least one. */
  function tickBoxes(cues, id, want) {
    const all = show.settings.surfaces.map(s => s.id);
    snapshot();
    for (const c of cues) {
      const now = new Set(Projection.surfacesOf(c.visual).map(s => s.id));
      const next = id === 'all' ? all : all.filter(x => x === id ? want : now.has(x));
      if (!next.length) { if (cues.length === 1) toast('A video cue has to show somewhere. Tick another screen first.', 3500); continue; }
      c.visual.surface = next[0]; c.visual.also = next.slice(1);
    }
    changed(true);
  }

  /* ---------- several cues at once ---------- */
  function multiHtml() {
    const list = [...Model.walk(show.cues)].map(([c]) => c).filter(c => selSet.has(c.id)), vids = list.filter(c => c.kind === 'video');
    return `<div class="insp multi"><div class="ihead"><span class="ititle"><b>${list.length}</b> cues selected</span><div class="itabs"><button class="on">Selection</button></div></div>
      <div class="ipane"><p class="muted" style="column-span:all">${list.slice(0, 12).map(c => esc((c.num ? c.num + ' ' : '') + Model.title(c, show))).join(' · ')}${list.length > 12 ? ' …' : ''}</p>
      <div class="mbtns">
        <button data-multi="group" title="⌘G">Make a group from them</button>
        <button data-multi="renum">Renumber…</button>
        <button data-multi="copy" title="⌘C">Copy</button>
        <button data-multi="flag">Flag</button><button data-multi="unflag">Unflag</button>
        <button data-multi="arm">Arm</button><button data-multi="disarm">Disarm</button>
        <label>Colour <input type="color" data-multi-col value="#6F9BC4"></label><button data-multi="nocolor">Default colour</button>
        ${show.lists.length > 1 ? `<label>Move to <select data-multi-list><option value="">choose a list…</option>${show.lists.map((l, i) => i === show._li ? '' : `<option value="${i}">${esc(l.name)}</option>`).join('')}</select></label>` : ''}
        <button data-multi="del" class="danger">Delete them</button>
      </div>${vids.length && show.settings.surfaces.length > 1 ? `<div class="mboxes"><b>${vids.length} video cue${vids.length === 1 ? '' : 's'} show${vids.length === 1 ? 's' : ''} on</b>${boxTicks(vids, 'mboxes')}</div>` : ''}</div></div>`;
  }
  $('#inspector').addEventListener('click', e => {
    const tick = e.target.closest('[data-act="mboxes"]');
    if (tick) return tickBoxes([...Model.walk(show.cues)].map(([c]) => c).filter(c => selSet.has(c.id) && c.kind === 'video'), tick.dataset.id, tick.checked);
    const b = e.target.closest('[data-multi]'); if (!b) return;
    const a = b.dataset.multi, list = [...Model.walk(show.cues)].map(([c]) => c).filter(c => selSet.has(c.id));
    if (a === 'group') return groupSelected();
    if (a === 'renum') return openRenumber();
    if (a === 'copy') return copySel(false);
    if (a === 'del') return deleteSelected();
    snapshot();
    if (a === 'flag' || a === 'unflag') list.forEach(c => c.flag = a === 'flag');
    if (a === 'arm' || a === 'disarm') list.forEach(c => c.armed = a === 'arm');
    if (a === 'nocolor') list.forEach(c => c.color = null);
    changed();
  });
  $('#inspector').addEventListener('change', e => {
    if (e.target.matches('[data-multi-col]')) { snapshot(); [...Model.walk(show.cues)].forEach(([c]) => { if (selSet.has(c.id)) c.color = e.target.value; }); changed(); }
    if (e.target.matches('[data-multi-list]') && e.target.value !== '') {
      const to = show.lists[+e.target.value], list = selectedTop().filter(c => !Model.parentOf(show, c.id));
      if (!list.length) return toast('Only top-level cues can move to another list.');
      snapshot(); for (const c of list) { show.cues.splice(show.cues.indexOf(c), 1); to.cues.push(c); }
      toast(`Moved ${list.length} cues to ${to.name}`, 2500); sel = null; changed();
    }
  });

  /* ---------- find and go to ---------- */
  function openFind() {
    const dlg = $('#findDlg'), inp = $('#findText'), out = $('#findList');
    const run = () => {
      const q = inp.value.trim().toLowerCase();
      const hits = q ? [...Model.all(show)].map(([c]) => c).filter(c => [c.num, Model.title(c, show), c.notes, c.sound?.fileName, c.visual?.fileName, c.visual?.text].some(x => x && String(x).toLowerCase().includes(q))).slice(0, 60) : [];
      out.innerHTML = hits.map((c, i) => `<button data-hit="${c.id}" class="${i === 0 ? 'on1' : ''}"><b>${esc(c.num)}</b> ${esc(Model.title(c, show))}<small>${esc(show.lists[Model.listIndexOf(show, c.id)]?.name || '')}${c.notes ? ' · ' + esc(c.notes.slice(0, 60)) : ''}</small></button>`).join('') || (q ? '<p class="muted">No cues match.</p>' : '');
    };
    inp.oninput = run;
    inp.onkeydown = e => { if (e.key === 'Enter') { const b = out.querySelector('[data-hit]'); if (b) b.click(); } };
    out.onclick = e => { const b = e.target.closest('[data-hit]'); if (!b) return; dlg.close(); reveal(b.dataset.hit); };
    dlg.showModal(); inp.select(); run();
  }
  /** Shows a cue: its list, its groups open, selected (Edit) and scrolled into view. */
  function reveal(id) {
    const li = Model.listIndexOf(show, id); if (li < 0) return;
    if (li !== show._li) Engine.setList(li);
    for (let p = Model.parentOf(show, id); p; p = Model.parentOf(show, p.id)) openGroups.add(p.id);
    sel = id; selSet = new Set([id]);
    render();
    const row = listEl.querySelector(`.row[data-id="${id}"]`);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1200); }
  }
  function openGoto() {
    const dlg = $('#gotoDlg'), inp = $('#gotoText');
    inp.value = '';
    const go = () => {
      const n = inp.value.trim().toLowerCase(); if (!n) return;
      const c = [...Model.all(show)].map(([x]) => x).find(x => String(x.num).trim().toLowerCase() === n);
      if (!c) return toast('No cue numbered ' + inp.value.trim());
      const li = Model.listIndexOf(show, c.id); if (li !== show._li) Engine.setList(li);
      Engine.standby = topOf(c.id); dlg.close(); render();
      toast('Standing by: ' + (Model.find(show, Engine.standby).num || '') + ' ' + Model.title(Model.find(show, Engine.standby), show), 2000);
    };
    $('#gotoOk').onclick = go;
    inp.onkeydown = e => { if (e.key === 'Enter') go(); };
    dlg.showModal(); inp.focus();
  }
  /* ---------- show settings ---------- */
  function openSettings() {
    if (!show) { // home screen: only what belongs to this computer
      $('#setBody').innerHTML = `<div class="insp">
        <p class="muted" style="column-span:all;margin:0 0 6px">Open a show for its own settings (stopping times, new-cue defaults, MIDI, show clock).</p>
        <div class="h">THIS COMPUTER</div>
        <div class="f"><span>Sound</span><div class="in"><button id="setSound">Sound output…</button></div></div>
        <div class="f"><span>Cue list columns</span><div class="in">${COLS.map(([k, l]) => `<label><input type="checkbox" data-colset="${k}" ${hiddenCols.has(k) ? '' : 'checked'}> ${l}</label>`).join(' ')}</div></div>
      </div>`;
      $('#setBody').oninput = null;
      $('#setBody').onchange = e => { if (e.target.dataset.colset) setCol(e.target.dataset.colset, e.target.checked); };
      $('#setSound').onclick = () => { $('#setDlg').close(); $('#soundBtn').click(); };
      return $('#setDlg').open || $('#setDlg').showModal();
    }
    const st = show.settings;
    const d = st.defaults || { soundDb: 0, soundFadeIn: 0, soundFadeOut: 0, picFadeIn: 0, picFadeOut: 1, numStep: 1 };
    const n = (k, v, unit, step = 0.1, min = 0) => `<input type="number" data-set="${k}" value="${v}" step="${step}" min="${min}">${unit ? `<span class="muted">${unit}</span>` : ''}`;
    const tool = (id, label, key, on) => `<button data-tool="${id}" class="${on ? 'on' : ''}">${label}${key ? ` <small>${key}</small>` : ''}</button>`;
    $('#setBody').innerHTML = `<div class="tools">
      ${tool('findBtn', 'Find', '⌘F')}${tool('gotoBtn', 'Go to', '⌘J')}${tool('rehBtn', Engine.rehearsal ? 'Rehearsal: on' : 'Rehearsal', 'R', Engine.rehearsal)}${tool('projBtn', 'Projection')}
      ${tool('stageBtn', 'Stage View')}${tool('boBtn', Projection.blackout ? 'Blackout: on' : 'Blackout', 'B', Projection.blackout)}${tool('soundBtn', 'Sound')}${tool('ghBtn', 'GitHub')}
      ${tool('x:check', 'Pre-show check')}${tool('x:sheet', 'Cue sheet')}${tool('x:backup', 'Save a backup…')}${tool('x:lights', 'Cue lights')}
    </div><div class="insp">
      <div class="h">STOPPING</div>
      <div class="f"><span>Panic fade</span><div class="in">${n('panicTime', st.panicTime ?? 0.5, 's')}<span class="muted">Esc; twice = instant</span></div></div>
      <div class="f"><span>Fade out all</span><div class="in">${n('fadeAllTime', st.fadeAllTime ?? 3, 's')}<span class="muted">F</span></div></div>
      <div class="h">NEW CUES</div>
      <div class="f"><span>Sound level</span><div class="in">${n('d.soundDb', d.soundDb, 'dB', 1, -60)}</div></div>
      <div class="f"><span>Sound fade in / out</span><div class="in">${n('d.soundFadeIn', d.soundFadeIn, '')} ${n('d.soundFadeOut', d.soundFadeOut, 's')}</div></div>
      <div class="f"><span>Picture fade in / out</span><div class="in">${n('d.picFadeIn', d.picFadeIn, '')} ${n('d.picFadeOut', d.picFadeOut, 's')}</div></div>
      <div class="f"><span>Number new cues in steps of</span><div class="in">${n('d.numStep', d.numStep, '', 1, 1)}<span class="muted">e.g. 10 → 10, 20, 30</span></div></div>
      <div class="f"><span></span><div class="in"><button id="setRenum">Renumber this cue list…</button></div></div>
      <div class="h">THIS COMPUTER</div>
      <div class="f"><span>Sound</span><div class="in"><button id="setSound">Sound output…</button></div></div>
      <div class="f"><span>Screen</span><div class="in"><label><input type="checkbox" id="setAwake" ${Extras.awake ? 'checked' : ''}> Keep this computer awake while a show is open</label><span class="muted">${!Extras.awake ? '' : !navigator.wakeLock ? 'this browser can’t' : Extras.awakeHeld ? 'awake now' : Extras.awakeRefused ? 'the browser refused: set screen sleep to Never' : 'starting…'}</span></div></div>
      <div class="f"><span>GO</span><div class="in"><label><input type="checkbox" id="setGoNext" ${Engine.goAdvances ? 'checked' : ''}> After GO, stand by the next cue</label><span class="muted">off: GO stays on its cue and you choose the next one</span></div></div>
      <div class="h">CUE LIST COLUMNS <span class="muted" style="font-weight:400;letter-spacing:0">(this computer; or right-click the column titles)</span></div>
      <div class="f"><span></span><div class="in">${COLS.map(([k, l]) => `<label><input type="checkbox" data-colset="${k}" ${hiddenCols.has(k) ? '' : 'checked'}> ${l}</label>`).join(' ')}</div></div>
      <div class="h">SHOW</div>
      <div class="f"><span></span><div class="in"><button id="setMidi">MIDI…</button><button id="setClock">Show clock sections…</button></div></div>
      <div class="h">TIMECODE IN</div>
      <div class="f"><span>Listen to</span><div class="in"><select id="tcSrc">${[['off', 'Nothing (off)'], ['mtc', 'MIDI timecode (MTC)'], ['ltc', 'Audio timecode (LTC) on a sound input']].map(([v, l]) => `<option value="${v}" ${(st.timecode?.source || 'off') === v ? 'selected' : ''}>${l}</option>`).join('')}</select><b id="tcNow" class="tcnow"></b></div></div>
      ${st.timecode?.source === 'ltc' ? `<div class="f"><span>Input</span><div class="in"><select id="tcIn"><option value="">Computer’s default input</option></select></div></div>` : ''}
      <div class="f"><span></span><div class="in"><span class="muted">Give cues a timecode in their Triggers tab. They start when the timecode passes it.</span></div></div>
      <div class="h">MIDI SHOW CONTROL IN</div>
      <div class="f"><span></span><div class="in"><label><input type="checkbox" id="mscOn" ${st.mscIn?.on ? 'checked' : ''}> Do what MSC from a lighting desk says</label> <label>Device ID <input type="number" id="mscDev" min="0" max="127" step="1" value="${st.mscIn?.dev ?? 127}" style="width:64px"></label></div></div>
      <div class="f"><span></span><div class="in"><span class="muted">GO (with a cue number, starts that cue), STOP, RESUME, LOAD (moves the standby), ALL OFF and RESET. 127 = answer any device ID.</span></div></div>
      <div class="h">SCRIPT CUES</div>
      <div class="f"><span></span><div class="in"><label><input type="checkbox" id="scriptsOn" ${Engine.scriptsOn ? 'checked' : ''}> Run this show’s script cues on this computer</label><span class="muted">off until you turn it on, as a show from someone else could carry a script</span></div></div>
    </div>`;
    $('#setBody').insertAdjacentHTML('beforeend', remoteHtml());
    wireRemote();
    const body = $('#setBody');
    body.onfocusin = () => snapshot();
    body.oninput = e => {
      const k = e.target.dataset.set; if (!k) return;
      const v = parseFloat(e.target.value); if (!isFinite(v)) return;
      if (k.startsWith('d.')) { st.defaults = st.defaults || Object.assign({}, d); st.defaults[k.slice(2)] = k === 'd.numStep' ? Math.max(1, Math.round(v)) : v; }
      else st[k] = Math.max(0, v);
      changed(false);
    };
    body.onchange = e => { if (e.target.dataset.colset) setCol(e.target.dataset.colset, e.target.checked); };
    // Tools: the toggles stay here and show their state; the rest open their own window
    $('#setBody .tools').onclick = e => {
      const b = e.target.closest('[data-tool]'); if (!b) return;
      const id = b.dataset.tool, toggle = id === 'rehBtn' || id === 'boBtn';
      if (!toggle) $('#setDlg').close();
      if (id.startsWith('x:')) return ({ 'x:check': Extras.openCheck, 'x:sheet': Extras.cueSheet, 'x:backup': Extras.saveBackup, 'x:lights': Lights.openPanel })[id]();
      $('#' + id).click();
      if (toggle) setTimeout(openSettings, 0);
    };
    $('#setRenum').onclick = () => { $('#setDlg').close(); selSet = new Set(sel ? [sel] : []); openRenumber(); };
    $('#setSound').onclick = () => { $('#setDlg').close(); $('#soundBtn').click(); };
    $('#setMidi').onclick = () => { $('#setDlg').close(); openMidi(); };
    $('#setClock').onclick = () => { $('#setDlg').close(); openClockDlg(); };
    const tcSet = patch => { snapshot(); st.timecode = Object.assign({ source: 'off', input: '', fps: 30 }, st.timecode || {}, patch); changed(false); TC.apply(); };
    $('#tcSrc').onchange = e => { tcSet({ source: e.target.value }); openSettings(); };
    if ($('#tcIn')) Sound.inputs().then(l => { $('#tcIn').innerHTML += l.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === st.timecode?.input ? 'selected' : ''}>${esc(d.label || 'Input ' + d.deviceId.slice(0, 6))}</option>`).join(''); $('#tcIn').onchange = e => tcSet({ input: e.target.value }); });
    const mscSet = () => { snapshot(); st.mscIn = { on: $('#mscOn').checked, dev: clamp(parseInt($('#mscDev').value, 10) || 0, 0, 127) }; changed(false); if (st.mscIn.on) Midi.enable({ sysex: true }); };
    $('#mscOn').onchange = mscSet; $('#mscDev').onchange = mscSet;
    $('#scriptsOn').onchange = e => { Engine.allowScripts(e.target.checked); render(); };
    $('#setGoNext').onchange = e => { Engine.goAdvances = e.target.checked; render(); };
    $('#setAwake').onchange = e => { Extras.setAwake(e.target.checked); setTimeout(openSettings, 300); };
    if (!$('#setDlg').open) $('#setDlg').showModal();
  }
  // live timecode readout in Settings and the footer
  setInterval(() => {
    if (typeof TC === 'undefined') return;
    const on = TC.listening, txt = TC.text(TC.now), run = TC.running;
    const el = $('#tcNow'); if (el) { el.textContent = on ? txt + (run ? '' : ' (no signal)') : ''; el.classList.toggle('run', run); }
    const fs = $('#tcStatus'); fs.hidden = !on || $('#app').hidden; fs.textContent = 'TC ' + txt; fs.classList.toggle('run', run);
  }, 100);

  /* ---------- phone remote (Settings) ---------- */
  function remoteHtml() {
    const on = Remote.on;
    return `<div class="insp"><div class="h">PHONE REMOTE <span class="muted" style="font-weight:400;letter-spacing:0">(this computer)</span></div>
      <div class="f"><span></span><div class="in"><label><input type="checkbox" id="remOn" ${on ? 'checked' : ''}> Let a phone control this computer</label>${on ? `<label><input type="checkbox" id="remCtl" ${Remote.control ? 'checked' : ''}> Its buttons work (off = watch only)</label>` : ''}</div></div>
      ${on ? `<div class="f"><span>Room code</span><div class="in"><b class="roomcode">${esc(Remote.room)}</b><button id="remNew">New code</button><span class="muted" id="remState"></span></div></div>
      <div class="f"><span>On the phone</span><div class="in remq"><div id="remQr"></div><div><a href="${esc(Remote.url())}" target="_blank" rel="noopener">${esc(Remote.url())}</a><p class="muted">Scan the code with the phone’s camera, or open the address and type the room code. The phone shows the whole cue list: tap a cue, then <b>Stand by</b> to stand it by. ${/^(localhost|127\.)/.test(location.hostname) ? '<b>This copy runs on localhost, so a phone can’t open it: use the published site.</b> ' : ''}Messages go through a public relay on the internet: anyone with the room code can press GO, so make a new code after the show.</p></div></div></div>` : ''}
    </div>`;
  }
  function wireRemote() {
    $('#remOn').onchange = e => { Remote.setOn(e.target.checked); openSettings(); };
    if (!Remote.on) return;
    $('#remCtl').onchange = e => Remote.setControl(e.target.checked);
    $('#remNew').onclick = () => { Remote.newRoom(); openSettings(); };
    const stEl = () => { const el = $('#remState'); if (el) el.textContent = Remote.connected ? (Remote.phones ? `connected · ${Remote.phones} phone${Remote.phones > 1 ? 's' : ''}` : 'connected · no phone yet') : 'connecting to the relay…'; };
    stEl(); Remote.onChange(stEl);
    qr($('#remQr'), Remote.url());
  }
  /** A QR code (js/qr.js, drawn here: nothing loads from the internet). */
  function qr(el, text) {
    if (!el) return;
    try { el.innerHTML = QR.svg(text); } catch (e) { el.innerHTML = '<span class="muted">(link too long for a QR code)</span>'; }
  }
  $('#setBtn').onclick = openSettings;
  $('#homeSetBtn').onclick = openSettings;
  // ⌘, opens Settings anywhere (the usual Mac shortcut)
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === ',' && !document.querySelector('dialog[open]')) { e.preventDefault(); openSettings(); }
  });
  $('#findBtn').onclick = openFind;
  $('#gotoBtn').onclick = openGoto;
  /** The selected cues in list order, leaving out any inside a selected group. */
  function selectedTop() {
    const all = [...Model.walk(show.cues)].map(([c]) => c);
    const ids = selSet.size ? selSet : new Set(sel ? [sel] : []);
    return all.filter(c => ids.has(c.id) && !ancestors(c.id).some(a => ids.has(a.id)));
  }
  const ancestors = id => { const out = []; for (let p = Model.parentOf(show, id); p; p = Model.parentOf(show, p.id)) out.push(p); return out; };
  function deleteSelected() {
    const list = selectedTop(); if (!list.length) return;
    if (list.length === 1) return deleteCue(list[0].id);
    snapshot();
    const vis = visibleIds(), after = vis.slice(vis.indexOf(list[list.length - 1].id) + 1).find(id => !list.some(c => c.id === id || [...Model.walk([c])].some(([x]) => x.id === id)));
    for (const c of list) { const l = Model.listOf(show, c.id); l.splice(l.findIndex(x => x.id === c.id), 1); }
    sel = after || null; selSet = new Set(sel ? [sel] : []);
    toast(`Deleted ${list.length} cues (⌘Z brings them back)`, 3000);
    changed();
  }
  /** ⌘G: put the selected cues in a new group, where the first of them was. */
  function groupSelected() {
    const list = selectedTop(); if (!list.length) return;
    const home = Model.listOf(show, list[0].id);
    if (list.some(c => Model.listOf(show, c.id) !== home)) return toast('To group cues, select cues side by side in the same list or group.');
    snapshot();
    const g = Model.newCue('group');
    if (home === show.cues) g.num = nextNum(show.lists.flatMap(l => l.cues));
    const at = home.findIndex(x => x.id === list[0].id);
    for (const c of list) home.splice(home.findIndex(x => x.id === c.id), 1);
    home.splice(at, 0, g);
    g.children = list;
    // the group takes over the first cue's place in the sequence
    if (home === show.cues) { g.after = list[list.length - 1].after; g.autoTime = list[list.length - 1].autoTime; list.forEach(c => { c.after = 'go'; }); }
    sel = g.id; selSet = new Set([g.id]); openGroups.add(g.id);
    changed();
  }
  function copySel(cut) {
    const list = selectedTop(); if (!list.length) return;
    clip = JSON.stringify(list);
    try { localStorage.setItem('sav-clip', clip); } catch (e) { }
    if (cut) { deleteSelected(); toast(`Cut ${list.length} cue${list.length > 1 ? 's' : ''}`, 1500); }
    else toast(`Copied ${list.length} cue${list.length > 1 ? 's' : ''}`, 1500);
  }
  /** ⌘V: new copies after the selected cue. Fades and transport cues pasted with their target follow the copy. */
  function pasteClip() {
    const src = clip || localStorage.getItem('sav-clip'); if (!src) return toast('Nothing copied yet.');
    let cues; try { cues = JSON.parse(src); } catch (e) { return; }
    snapshot();
    const map = new Map();
    for (const c of cues) for (const [x] of Model.walk([c])) { const n = uid(); map.set(x.id, n); x.id = n; }
    const used = new Set([...Model.all(show)].map(([x]) => x.num).filter(Boolean));
    const keys = new Set([...Model.all(show)].map(([x]) => x.hotkey).filter(Boolean));
    let list = show.cues, at = list.length;
    if (sel && Model.find(show, sel)) { list = Model.listOf(show, sel); at = list.findIndex(x => x.id === sel) + 1; }
    for (const c of cues) {
      for (const [x] of Model.walk([c])) {
        if (x.fade?.target && map.has(x.fade.target)) x.fade.target = map.get(x.fade.target);
        if (x.ctl?.target && map.has(x.ctl.target)) x.ctl.target = map.get(x.ctl.target);
        if (x.num && used.has(x.num)) x.num = (x === c && list === show.cues) ? nextNum(show.lists.flatMap(l => l.cues).concat(cues)) : '';
        if (x.num) used.add(x.num);
        if (x.hotkey && keys.has(x.hotkey)) x.hotkey = '';   // a copy doesn't steal the original's hotkey
      }
      Model.migrate({ lists: [{ cues: [c] }], settings: show.settings });
      list.splice(at++, 0, c);
    }
    selSet = new Set(cues.map(c => c.id)); sel = cues[cues.length - 1].id;
    toast(`Pasted ${cues.length} cue${cues.length > 1 ? 's' : ''}`, 1500);
    changed();
  }
  /** Renumber the selected cues (or the whole list) from a start, in steps. */
  function openRenumber() {
    const list = selSet.size > 1 ? [...Model.walk(show.cues)].map(([c]) => c).filter(c => selSet.has(c.id)) : null;
    $('#renWhat').textContent = list ? `The ${list.length} selected cues, in list order.` : `Every top-level cue in “${show.lists[show._li].name}”.`;
    $('#renDlg').showModal();
    $('#renOk').onclick = () => {
      const start = parseFloat($('#renStart').value), step = parseFloat($('#renStep').value);
      if (!isFinite(start) || !isFinite(step) || step <= 0) return toast('Type a start number and a step above 0.');
      const cues = list || show.cues;
      const nums = cues.map((c, i) => String(+(start + i * step).toFixed(3)));
      const clash = [...Model.all(show)].filter(([x]) => !cues.includes(x) && nums.includes(x.num)).map(([x]) => x.num);
      if (clash.length) return toast('Those numbers clash with cue ' + clash.slice(0, 5).join(', ') + '. Pick another start.', 5000);
      snapshot(); cues.forEach((c, i) => { c.num = nums[i]; }); $('#renDlg').close(); changed();
    };
  }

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
    if (list === show.cues) d.num = nextNum(show.lists.flatMap(l => l.cues));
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
    if (cmd && !e.shiftKey && !e.altKey) {
      const ck = e.key.toLowerCase();
      if (ck === 'f') { e.preventDefault(); return openFind(); }
      if (ck === 'j') { e.preventDefault(); return openGoto(); }
      if (ck === 'a' && mode === 'edit') { e.preventDefault(); selSet = new Set(visibleIds()); sel = sel || [...selSet][0] || null; return render(); }
      if (mode === 'edit' && ck === 'c' && sel) { e.preventDefault(); return copySel(false); }
      if (mode === 'edit' && ck === 'x' && sel) { e.preventDefault(); return copySel(true); }
      if (mode === 'edit' && ck === 'v') { e.preventDefault(); return pasteClip(); }
      if (mode === 'edit' && ck === 'g' && sel) { e.preventDefault(); return groupSelected(); }
    }
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat && now() - lastGo > 300) { lastGo = now(); $('#go').click(); } return; }
    if (e.key === 'Escape') { e.preventDefault(); return Engine.panic(); }
    if (Triggers.key(e)) return;
    if (cmd || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'p') return Engine.togglePause();
    if ((e.key === '[' || e.key === ']') && show.lists.length > 1) { Engine.setList((show._li + (e.key === ']' ? 1 : show.lists.length - 1)) % show.lists.length); sel = null; return render(); }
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
      else { const flat = visibleIds(); const i = flat.indexOf(sel); sel = flat[clamp(i + d, 0, flat.length - 1)]; selSet = new Set(sel ? [sel] : []); }
      return render();
    }
    if (mode === 'edit' && sel && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const c = Model.find(show, sel);
      if (c?.kind === 'group') return toggleGroup(c.id, e.key === 'ArrowRight');
      if (e.key === 'ArrowLeft') { const p = Model.parentOf(show, sel); if (p) toggleGroup(p.id, false); }
      return;
    }
    if (mode === 'edit' && sel && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); return deleteSelected(); }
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
      <p>Choose the SQ5 (its USB connection). Mains go to USB 1–2 and the monitors to USB 3–4, so route those on the desk.</p>
      <label style="margin-bottom:10px">Output <select id="devSel" style="flex:1">
        <option value="">Computer’s default output</option>
        ${devs.filter(d => d.deviceId !== 'default').map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === p.deviceId ? 'selected' : ''}>${esc(d.label || 'Output ' + d.deviceId.slice(0, 6))}</option>`).join('')}
      </select></label>
      ${named ? '' : '<p><button id="unlockBtn">Show device names</button> Chrome hides the names until you allow the microphone once. Nothing is recorded.</p>'}
      <p id="chInfo">${Sound.ready ? (Sound.channels >= 4 ? 'This output has ' + Sound.channels + ' channels: mains and monitors both work, and Custom outputs can use 1–' + Sound.channels + '.' : 'This output has only ' + Sound.channels + ' channel' + (Sound.channels === 1 ? '' : 's') + ': the monitors will be silent.') : 'Sound starts with the first GO or test tone.'}</p>
      <div class="insp">
        <div class="f"><span>Mains level</span><div class="in"><input type="range" min="-40" max="10" step="1" value="${p.mainsDB}" data-m="mains"><span class="val">${p.mainsDB} dB</span><button data-tone="mains">Test tone</button></div></div>
        <div class="f"><span>Monitors level</span><div class="in"><input type="range" min="-40" max="10" step="1" value="${p.monsDB}" data-m="mons"><span class="val">${p.monsDB} dB</span><button data-tone="mons">Test tone</button></div></div>
      </div>
      <div class="h" style="margin-top:12px">OUTPUT CHECK</div>
      <div class="ochk">${Array.from({ length: Sound.ready ? Sound.channels : 2 }, (_, o) => `<button data-out="${o}">${o + 1}</button>`).join('')}<button id="outCycle">Each in turn</button></div>
      <p class="muted" style="margin:4px 0 0">A 1 kHz tone on one output at a time, to check the patching on the desk.${Sound.ready ? '' : ' Play a test tone first, so the browser can say how many outputs there are.'}</p>
      <p class="muted" style="margin-top:12px">These belong to this computer, not the show. Test tones are 1 second at −20 dB.</p>
      <p><button id="midiOpen">MIDI…</button> <span class="muted">MIDI output for MIDI cues, and GO / Pause / Panic from a MIDI device</span></p>`;
    $('#midiOpen').onclick = () => { $('#soundDlg').close(); openMidi(); };
    const lit = o => $$('#soundBody [data-out]').forEach(b => b.classList.toggle('on', +b.dataset.out === o));
    $$('#soundBody [data-out]').forEach(b => b.onclick = async () => { clearInterval(renderSoundDlg.cyc); const o = +b.dataset.out; lit(o); await Sound.toneOut(o, 1); setTimeout(() => lit(-1), 1000); });
    $('#outCycle').onclick = async () => {
      clearInterval(renderSoundDlg.cyc); await Sound.ensure();
      let o = 0; const n = Sound.channels;
      const step = () => { if (o >= n || !$('#soundDlg').open) { clearInterval(renderSoundDlg.cyc); lit(-1); return; } lit(o); Sound.toneOut(o, 1); o++; };
      step(); renderSoundDlg.cyc = setInterval(step, 1500);
    };
    $('#devSel').onchange = async e => {
      if (Engine.playing().length && !(await confirmBox('Changing the output stops everything that’s playing. Carry on?'))) { renderSoundDlg(); return; }
      Engine.stopAll(true);
      await Sound.setDevice(e.target.value, e.target.selectedOptions[0].textContent);
      renderSoundDlg(); renderStatus();
    };
    const ub = $('#unlockBtn'); if (ub) ub.onclick = async () => { await Sound.unlockNames(); renderSoundDlg(); };
    $$('#soundBody [data-m]').forEach(r => r.oninput = () => { Sound.setMaster(r.dataset.m, +r.value); r.nextElementSibling.textContent = r.value + ' dB'; });
    $$('#soundBody [data-tone]').forEach(b => b.onclick = async () => { await Sound.tone(b.dataset.tone); renderStatus(); $('#chInfo').textContent = Sound.channels >= 4 ? 'This output has ' + Sound.channels + ' channels: mains and monitors both work, and Custom outputs can use 1–' + Sound.channels + '.' : 'This output has only ' + Sound.channels + ' channel' + (Sound.channels === 1 ? '' : 's') + ': the monitors will be silent.'; });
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
    chooseFile(id) { pendingFileFor = id; const c = Model.find(show, id); pickFiles(c.kind === 'sound' ? 'audio/*,video/*' : c.kind === 'midifile' ? '.mid,.midi,audio/midi' : 'video/*,image/*'); },
    deleteCue, duplicate, nudge, outOfGroup, deleteSelected, groupSelected, openRenumber, toggleGroup,
    get selSet() { return selSet; }, copySel, pasteClip, reveal, brokenWhy, boxTicks, tickBoxes, qr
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
    if (fmt === 'dbs') return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1).replace(/\.0$/, '') + ' dB';
    if (fmt === 'hz') return v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz' : Math.round(v) + ' Hz';
    if (fmt === 'num1') return (+v).toFixed(1);
    if (fmt === 'deg') return Math.round(v) + '°';
    if (fmt === 'wet') return v <= 0 ? 'Off' : Math.round(v) + '%';
    if (fmt === 'secs') return v + ' s';
    if (fmt === 'off') return Math.abs(v) < 0.005 ? '0' : (v > 0 ? '+' : '−') + Math.round(Math.abs(v) * 100) + '%'; if (fmt === 'db') return v <= SILENCE_DB ? '−∞ dB' : (v > 0 ? '+' : '') + Math.round(v) + ' dB'; if (fmt === 'pct') return Math.round(v * 100) + '%'; return v; }

  /* Sections that fold away; which ones are open is remembered in this browser. */
  const openSecs = new Set(JSON.parse(localStorage.getItem('sav-insp-open') || '[]'));
  /* The settings are in tabs (Basics, the cue's own tab, then extras, Triggers). Extra
     sections register themselves as tabs while the settings are built. */
  let extra = [], activeTab = 'main';
  const more = (id, title, inner) => { extra.push({ id, label: title, html: inner }); return ''; };
  const KIND_TAB = { midifile: 'MIDI file', script: 'Script', sound: 'Audio', video: 'Picture', group: 'Group', fade: 'Fade', wait: 'Wait', mic: 'Mic', midi: 'MIDI', start: 'Target', stop: 'Target', pause: 'Target', devamp: 'Target', goto: 'Target', arm: 'Target' };
  const pct = (c, k, min, max, step) => rng(c, k, min, max, step, 'pct');

  function fileRow(c, which) {
    const o = which === 'sound' ? c.sound : which === 'midifile' ? c.midifile : c.visual;
    const miss = UI.isMissing(c);
    return f('File', `<div class="file" style="flex:1"><b class="${miss ? 'miss' : ''}" title="${esc(o.fileName)}">${o.fileName ? esc(o.fileName) + (miss ? ' (missing)' : '') : 'None'}</b><button data-act="file">${o.file ? 'Replace…' : 'Choose…'}</button></div>`);
  }

  const ROUTES = [['both', 'Mains and monitors'], ['mains', 'Mains only'], ['mons', 'Monitors only'], ['custom', 'Custom outputs…']];
  /** How many outputs the grid shows: the device's, and at least 8 so a show can be set up away from the desk. */
  const gridRows = () => clamp(Math.max(Sound.channels || 2, 8), 2, 16);
  /** The output grid: a level from the file's left and right to each output (blank = not sent). */
  function outGrid(c, key) {
    const m = get(c, key + '.matrix') || [], n = gridRows(), dev = Sound.ready ? Sound.channels : null;
    let g = `<table class="ogrid"><tr><th>Output</th><th>from L</th><th>from R</th></tr>`;
    for (let o = 0; o < n; o++) {
      const off = dev != null && o >= dev;
      g += `<tr class="${off ? 'off' : ''}"><td>${o + 1}${off ? ' <small>not on this device</small>' : ''}</td>` + [0, 1].map(i => `<td><input type="number" data-k="${key}.matrix.${o}.${i}" data-t="nnum" step="1" min="-60" max="10" value="${m[o]?.[i] ?? ''}" placeholder="—"></td>`).join('') + '</tr>';
    }
    return f('Outputs', g + `</table><span class="muted">dB, blank = not sent. ${dev ? 'This device has ' + dev + ' outputs.' : 'Sound starts with the first GO.'}</span>`, 'wide');
  }
  /** EQ and reverb, for Sound and Mic cues. */
  function effects(c, key) {
    const e = get(c, key + '.eq'), v = get(c, key + '.verb');
    let m = '<div class="h">EQ</div>';
    m += f('', chk(c, key + '.eq.on', 'EQ on') + '<button data-act="eqflat">Flat</button>');
    m += f('Low (120 Hz)', rng(c, key + '.eq.low', -18, 18, 0.5, 'dbs'));
    m += f('Mid', rng(c, key + '.eq.mid', -18, 18, 0.5, 'dbs'));
    m += f('Mid at', rng(c, key + '.eq.midF', 100, 8000, 10, 'hz'));
    m += f('High (8 kHz)', rng(c, key + '.eq.high', -18, 18, 0.5, 'dbs'));
    m += '<div class="h">REVERB</div>';
    m += f('Amount', rng(c, key + '.verb.mix', 0, 100, 1, 'wet'));
    m += f('Room size', rng(c, key + '.verb.size', 0.5, 8, 0.5, 'secs'));
    m += '<p class="muted">Changes are heard straight away while the cue plays. A Fade cue can fade the EQ.</p>';
    return more('fx', 'EQ & Reverb' + ((e.on !== false && (e.low || e.mid || e.high)) || v.mix ? ' •' : ''), m);
  }

  function html(c) {
    const show = UI.show, top = !Model.parentOf(show, c.id);
    extra = [];
    let h = '';
    h += f('Number', txt(c, 'num')) + f('Name', txt(c, 'name', Model.title(c, show)));
    h += f('Delay', num(c, 'delay', { min: 0, unit: 's' }));
    if (top) h += f('Then', sel(c, 'after', [['go', 'Wait for GO'], ['auto', 'Start next after…'], ['follow', 'Start next when done']]) + (c.after === 'auto' ? num(c, 'autoTime', { min: 0, unit: 's' }) : ''));
    if (top && show.lists.length > 1) h += f('Cue list', `<select data-act-sel="movelist">${show.lists.map((l, i) => `<option value="${i}" ${i === show._li ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>`);
    if (top && show.settings.clock?.sections.length) h += f('Starts clock section', sel(c, 'clock', [['', '—'], ...show.settings.clock.sections.map(x => [x.id, x.name])]));
    h += f('Flag', chk(c, 'flag', 'Flag for later') + ' ' + chk(c, 'armed', 'Armed') + '<span class="muted">disarmed = does nothing</span>');
    h += f('Colour', `<input type="color" data-k="color" data-t="str" value="${esc(c.color || Model.colors[c.kind])}">${c.color ? '<button data-act="nocolor">Default</button>' : ''}`);
    h += f('Notes', `<textarea data-k="notes" data-t="str" placeholder="Shown large next to GO when this cue is standing by">${esc(c.notes)}</textarea>`, 'wide');
    const lps = show.settings.lights?.positions || [];
    if (top && lps.length) h += f('Cue light', lps.map(p => `<label><input type="checkbox" data-act="light" data-id="${p.id}" ${(c.lights || []).includes(p.id) ? 'checked' : ''}> ${esc(p.name)}</label>`).join(' ') + '<span class="muted">amber while this cue stands by, green when it goes</span>');
    if (c.kind !== 'memo') triggers(c);
    const basics = h; h = '';

    if (c.kind === 'sound') {
      h += '<div class="sec"></div>' + fileRow(c, 'sound');
      if (c.sound.duration) h += f('Length', `<span class="muted">${clock(c.sound.duration)}</span>`);
      if (c.sound.file && c.sound.duration) h += `<div class="wave" data-wave title="Drag the handles: S start, E end, and the amber loop"><canvas></canvas><div class="wl"><span><b class="ws">S</b> start <b class="we">E</b> end <b class="wlp">⟲</b> loop</span><span>${Model.hasLoop(c.sound) ? '<button data-act="noloop">Remove loop</button>' : '<button data-act="addloop">Add a loop (vamp)</button>'}</span></div></div>`;
      h += f('Level', rng(c, 'sound.db', -60, 10, 1, 'db'));
      h += f('Speakers', sel(c, 'sound.route', ROUTES));
      if (c.sound.route === 'custom') h += outGrid(c, 'sound');
      h += f('Fade in', num(c, 'sound.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'sound.fadeOut', { min: 0, unit: 's', ph: '0' }) + '<span class="muted">when stopped</span>');
      h += f('Start at', num(c, 'sound.start', { min: 0, unit: 's' })) + f('End at', num(c, 'sound.end', { min: 0, unit: 's', nullable: true, ph: 'end' }));
      h += f('Plays', num(c, 'sound.plays', { min: 0, step: 1 }) + '<span class="muted">0 = loop forever</span>');
      if (Model.hasLoop(c.sound)) {
        h += f('Loop from', num(c, 'sound.loopStart', { min: 0, unit: 's', step: 0.01, nullable: true, ph: 'start' })) + f('Loop to', num(c, 'sound.loopEnd', { min: 0, unit: 's', step: 0.01, nullable: true }));
        h += f('Loops', num(c, 'sound.loopCount', { min: 0, step: 1 }) + '<span class="muted">0 = until a Devamp cue</span>');
        (c.sound.moreLoops || []).forEach((x, i) => {
          h += f('Loop ' + (i + 2), num(c, `sound.moreLoops.${i}.start`, { min: 0, unit: 'to', step: 0.01 }) + num(c, `sound.moreLoops.${i}.end`, { min: 0, unit: 's ×', step: 0.01 }) + num(c, `sound.moreLoops.${i}.count`, { min: 0, step: 1 }) + `<button data-act="delloop" data-i="${i}" title="Remove this loop">✕</button>`);
        });
        h += f('', '<button data-act="moreloop">Add another loop</button><span class="muted">each Devamp leaves the loop it’s in and goes on to the next</span>');
      }
      let m = f('Left / right', rng(c, 'sound.pan', -1, 1, 0.05, 'pan') + (c.sound.pan ? '<button data-act="centre">Centre</button>' : ''));
      m += f('Speed', rng(c, 'sound.rate', 0.5, 2, 0.05, 'rate'));
      m += f('', chk(c, 'sound.pitch', 'Pitch changes with speed') + '<span class="muted">off = same pitch</span>');
      m += f('Fade shape', sel(c, 'sound.shape', [['even', 'Even (steady in dB)'], ['smooth', 'Smooth S-curve'], ['linear', 'Straight line']]));
      m += f('Duck others', rng(c, 'sound.duck', -40, 0, 1, 'duck'));
      m += f('Duck over', num(c, 'sound.duckTime', { min: 0, unit: 's' }) + '<span class="muted">down and back up</span>');
      m += f('Fade out at end', num(c, 'sound.endFade', { min: 0, unit: 's' }) + '<span class="muted">0 = none; on the last play</span>');
      h += more('sound', 'Playback', m);
      effects(c, 'sound');
    }
    if (c.kind === 'video') h += visual(c, show);
    if (c.kind === 'fade') {
      const opts = [['', '(choose a cue)']].concat([...Model.all(show)].map(([x]) => x).filter(x => ['sound', 'video', 'group', 'mic'].includes(x.kind) && x.id !== c.id).map(x => [x.id, (x.num ? x.num + ' ' : '') + Model.title(x, show)]));
      h += '<div class="sec"></div>' + f('Fade', sel(c, 'fade.target', opts));
      h += f('Duration', num(c, 'fade.duration', { min: 0, unit: 's' }));
      h += f('Curve', sel(c, 'fade.shape', [['smooth', 'S-curve (smooth start and end)'], ['even', 'Even (steady in dB)'], ['linear', 'Straight line']]));
      h += f('', chk(c, 'fade.stop', 'Stop it when the fade ends'));
      if (!c.fade.stop) {
        h += f('', chk(c, 'fade.changeSound', 'Fade the sound to'));
        if (c.fade.changeSound) h += f('Level', rng(c, 'fade.db', -60, 10, 1, 'db'));
        const tg = c.fade.target && Model.find(show, c.fade.target), tgs = tg && (tg.sound || tg.mic);
        if (tgs) {
          h += f('', chk(c, 'fade.changeEq', 'Fade the EQ to'));
          if (c.fade.changeEq) h += f('Low', rng(c, 'fade.eq.low', -18, 18, 0.5, 'dbs')) + f('Mid', rng(c, 'fade.eq.mid', -18, 18, 0.5, 'dbs')) + f('High', rng(c, 'fade.eq.high', -18, 18, 0.5, 'dbs'));
          h += f('', chk(c, 'fade.changeLevels', 'Fade output channels to') + (tgs.route === 'custom' ? '' : '<span class="muted">the target needs Custom outputs</span>'));
          if (c.fade.changeLevels && tgs.route === 'custom') {
            const tm = tgs.matrix || [];
            let g = `<table class="ogrid"><tr><th>Output</th><th>from L</th><th>from R</th></tr>`;
            for (let o = 0; o < gridRows(); o++) g += `<tr><td>${o + 1}</td>` + [0, 1].map(i => `<td><input type="number" data-k="fade.levels.${o}.${i}" data-t="nnum" step="1" min="-60" max="10" value="${c.fade.levels?.[o]?.[i] ?? ''}" placeholder="${tm[o]?.[i] ?? '—'}"></td>`).join('') + '</tr>';
            h += f('Channels', g + '</table><span class="muted">dB; blank = leave as it is; −60 = off. Grey numbers are the target’s own.</span>', 'wide');
          }
        }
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
      if ((c.mode || 'all') === 'all' && c.children.length) h += timeline(c, show);
      if (c.mode === 'playlist') h += f('Crossfade', num(c, 'xfade', { min: 0, unit: 's' }) + '<span class="muted">0 = one straight after another</span>');
      h += `<p class="muted" style="margin-top:8px">${{
        all: 'Every cue inside starts together when this group fires. Use each one’s delay to stagger them.',
        playlist: 'Plays the cues inside in order, each when the one before is done.',
        random: 'Plays one cue inside, picked at random. Each plays once before any repeats: good for a set of door slams or phone rings.'
      }[c.mode || 'all']} Drag cues onto the middle of the group row to put them in.</p>`;
    }
    if (Model.control.includes(c.kind)) {
      const opts = [['', '(choose a cue)']].concat([...Model.all(show)].map(([x]) => x).filter(x => x.id !== c.id).map(x => [x.id, (x.num ? x.num + ' ' : '') + Model.title(x, show)]));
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
      h += f('Message', sel(c, 'midi.type', [['sq', 'SQ5 scene recall'], ['pc', 'Program change (scene recall)'], ['cc', 'Controller (CC)'], ['note', 'Note on'], ['noteoff', 'Note off'], ['msc', 'MIDI Show Control (MSC)']]));
      if (m.type === 'msc') {
        h += f('Command', sel(c, 'midi.mscCmd', Object.entries(Midi.MSC_CMDS).map(([k, l]) => [k, l]), 'int'));
        if ([1, 2, 3, 5].includes(+m.mscCmd)) h += f('Cue number', txt(c, 'midi.mscQ', 'blank = the desk’s next cue')) + f('Cue list', txt(c, 'midi.mscList', 'optional'));
        if (+m.mscCmd === 7) h += f('Macro', txt(c, 'midi.mscQ', '0–127'));
        h += f('Kind of device', sel(c, 'midi.mscFmt', Object.entries(Midi.MSC_FMTS).map(([k, l]) => [k, l]), 'int'));
        h += f('Device ID', num(c, 'midi.mscDev', { min: 0, max: 127, step: 1 }) + '<span class="muted">127 = every device</span>');
        h += '<p class="muted" style="margin-top:6px">MSC tells a lighting desk (or other gear) to GO a cue by number. Chrome asks once to allow “system exclusive” MIDI. Set the desk to listen for MSC on the same device ID.</p>';
        h += f('', '<button data-act="midiSettings">MIDI settings…</button>');
      }
    }
    if (c.kind === 'midi' && c.midi.type !== 'msc') {
      const m = c.midi;
      h += f('Channel', num(c, 'midi.channel', { min: 1, max: 16, step: 1 }) + (m.type === 'sq' ? '<span class="muted">the SQ5’s own MIDI channel: Utility → General → MIDI</span>' : ''));
      if (m.type === 'sq') {
        h += f('Scene', num(c, 'midi.sqScene', { min: 1, max: 300, step: 1 }) + '<span class="muted">1–300, as numbered on the SQ5</span>');
        h += '<p class="muted" style="margin-top:6px">Recalls a saved scene on the SQ5 (a blank scene can’t be recalled). By USB cable the SQ5 is a MIDI device; over the mixer’s Wi‑Fi, run Allen &amp; Heath MIDI Control on this computer and send to its port.</p>';
        h += f('', '<button data-act="midiSettings">MIDI settings…</button>');
      } else {
      h += f({ pc: 'Program', cc: 'Controller', note: 'Note', noteoff: 'Note' }[m.type], num(c, 'midi.a', { min: 0, max: 127, step: 1 }) + (m.type === 'pc' ? '<span class="muted">0–127 (some desks count from 1)</span>' : ''));
      if (m.type === 'cc' || m.type === 'note') h += f(m.type === 'cc' ? 'Value' : 'Velocity', num(c, 'midi.b', { min: 0, max: 127, step: 1 }));
      h += f('', '<button data-act="midiSettings">MIDI settings…</button>');
      }
    }
    if (c.kind === 'midifile') {
      const outs = Midi.outputs();
      h += '<div class="sec"></div>' + fileRow(c, 'midifile');
      if (c.midifile.duration != null) h += f('Length', `<span class="muted">${clock(c.midifile.duration)}</span>`);
      h += f('Send to', Midi.ready ? sel(c, 'midifile.port', [['', 'Default (' + (Midi.prefs.out || outs[0]?.name || 'none') + ')']].concat(outs.map(o => [o.name, o.name]))) : '<button data-act="midiAllow">Allow MIDI</button>');
      h += f('Speed', rng(c, 'midifile.rate', 0.5, 2, 0.05, 'rate'));
      h += '<p class="muted" style="margin-top:8px">Plays a Standard MIDI File (.mid) out to a MIDI device: a keyboard, a sound module, or a desk that takes MIDI. Stopping it turns all notes off.</p>';
    }
    if (c.kind === 'script') {
      h += '<div class="sec"></div>';
      if (!Engine.scriptsOn) h += `<p class="warn">Script cues are off for this show on this computer. <button data-act="scriptsOn">Turn them on</button></p>`;
      h += f('Script', `<textarea class="code" data-k="script.code" data-t="str" spellcheck="false">${esc(c.script.code)}</textarea>`, 'wide');
      h += f('', '<button data-act="scriptTest">▶ Run it now</button>');
      h += `<details class="api"><summary>What a script can do</summary><pre>sa.go()                 press GO
sa.start(5)             start cue 5 (without moving the standby)
sa.stop(5)  sa.stop(5, 3)   stop cue 5 (over 3 seconds)
sa.pause(5)  sa.resume(5)
sa.standby(12)          move the standby to cue 12
sa.fadeAll()  sa.panic()
await sa.wait(2)        wait 2 seconds
sa.midi('pc', 1, 4)     MIDI: type, channel, number, value
sa.msc({ cmd: 1, q: '12' })   MSC GO cue 12
sa.say('Hello')         show a message
sa.playing()            numbers of the cues playing
sa.cue(5)               cue 5's settings
sa.timecode             the incoming timecode
fetch(url)              talk to a web address</pre>Scripts are JavaScript. The cue counts as done when the script finishes.</details>`;
    }
    if (c.kind === 'mic') {
      const m = c.mic;
      h += '<div class="sec"></div>';
      h += f('Input', `<select data-k="mic.device" data-t="str"><option value="">Computer’s default input</option>${micList.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === m.device ? 'selected' : ''}>${esc(d.label || 'Input ' + d.deviceId.slice(0, 6))}</option>`).join('')}</select>${micList.some(d => d.label) ? '' : '<button data-act="micNames">Show names</button>'}`);
      h += f('Level', rng(c, 'mic.db', -60, 10, 1, 'db'));
      h += f('Speakers', sel(c, 'mic.route', ROUTES));
      if (c.mic.route === 'custom') h += outGrid(c, 'mic');
      h += f('Left / right', rng(c, 'mic.pan', -1, 1, 0.05, 'pan'));
      h += f('Fade in', num(c, 'mic.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'mic.fadeOut', { min: 0, unit: 's' }) + '<span class="muted">when stopped</span>');
      h += `<p class="muted" style="margin-top:8px">Live sound from a microphone or line input, through the speakers until stopped. Watch for feedback. Chrome asks once to use the microphone.</p>`;
      effects(c, 'mic');
    }

    const tabs = [{ id: 'basics', label: 'Basics', html: basics }];
    const main = h.replace(/^(<div class="sec"><\/div>)+/, '');
    if (main.trim()) tabs.push({ id: 'main', label: KIND_TAB[c.kind] || 'Settings', html: main });
    const trig = extra.filter(t => t.id === 'trig');
    tabs.push(...extra.filter(t => t.id !== 'trig'), ...trig);
    const on = tabs.some(t => t.id === activeTab) ? activeTab : tabs.some(t => t.id === 'main') ? 'main' : 'basics';
    h = `<div class="insp"><div class="ihead"><span class="ititle"><b>${esc(c.num || '')}</b> ${esc(Model.title(c, show))} <small>${Model.kinds[c.kind].label}</small></span>`
      + `<div class="itabs" role="tablist">${tabs.map(t => `<button role="tab" data-tab="${t.id}" class="${t.id === on ? 'on' : ''}">${t.label}</button>`).join('')}</div>`
      + `<div class="acts"><button data-act="play" title="Play this cue only (V)">▶ Preview</button><button data-act="dup">Duplicate</button><button data-act="up" title="Move up">↑</button><button data-act="down" title="Move down">↓</button>${top ? '' : '<button data-act="out">Out of group</button>'}<button data-act="del" class="danger">Delete</button></div></div>`
      + `<div class="ipanes">${tabs.map(t => `<div class="ipane" data-pane="${t.id}" ${t.id === on ? '' : 'hidden'}>${t.html}</div>`).join('')}</div></div>`;
    return h;
    return h;
  }

  /* The group timeline: when each cue inside starts (its pre-wait) and how long it runs.
     Drag a bar sideways to change its pre-wait. */
  function timeline(g, show) {
    const kids = g.children.map(ch => { const l = Model.length(ch); return { ch, a: ch.delay || 0, len: typeof l === 'number' ? l : null }; });
    const end = Math.max(5, ...kids.map(k => k.a + (k.len ?? 3)));
    const scale = end * 1.15, step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find(x => scale / x <= 10) || 600;
    let ticks = ''; for (let t = 0; t <= scale; t += step) ticks += `<span style="left:${t / scale * 100}%">${clock(t).replace(/\.0$/, '')}</span>`;
    const rows = kids.map(k => `<div class="tlrow"><span class="tll">${esc(k.ch.num || '')} ${esc(Model.title(k.ch, show))}</span><div class="tlt"><div class="tlb ${k.len == null ? 'open' : ''}" data-ch="${k.ch.id}" title="Starts at ${clock(k.a)}${k.len != null ? ', runs ' + clock(k.len) : ''}. Drag to move." style="left:${k.a / scale * 100}%;width:${Math.max(0.8, (k.len ?? (scale - k.a)) / scale * 100)}%;background:${k.ch.color || Model.colors[k.ch.kind]}">${clock(k.a)}</div></div></div>`).join('');
    return `<div class="tl" data-tl data-scale="${scale}"><div class="tlh">Timeline <span class="muted">drag a bar to change when it starts</span></div><div class="tlrow"><span></span><div class="tlr">${ticks}</div></div>${rows}</div>`;
  }
  function wireTimeline(root) {
    const tl = root.querySelector('[data-tl]'); if (!tl) return;
    const scale = +tl.dataset.scale;
    tl.addEventListener('pointerdown', e => {
      const bar = e.target.closest('.tlb'); if (!bar) return;
      const ch = Model.find(UI.show, bar.dataset.ch); if (!ch) return;
      e.preventDefault(); bar.setPointerCapture(e.pointerId); UI.snapshot();
      const x0 = e.clientX, d0 = ch.delay || 0, w = bar.parentElement.getBoundingClientRect().width;
      bar.onpointermove = ev => {
        ch.delay = Math.max(0, Math.round((d0 + (ev.clientX - x0) / w * scale) * 10) / 10);
        bar.style.left = ch.delay / scale * 100 + '%'; bar.textContent = clock(ch.delay);
      };
      bar.onpointerup = bar.onpointercancel = () => { bar.onpointermove = null; UI.changed(true); };
    });
  }

  /* Triggers: hotkey, MIDI, time of day */
  let learning = null;
  function triggers(c) {
    let m = f('Hotkey', `<input data-hotkey value="${esc(c.hotkey ? Triggers.keyName(c.hotkey) : '')}" placeholder="click, then press a key" readonly style="width:150px">${c.hotkey ? '<button data-act="nokey">Clear</button>' : ''}`);
    m += f('MIDI', `<b style="font-weight:500">${learning === c.id ? 'Waiting for MIDI…' : esc(Midi.describe(c.midiIn))}</b><button data-act="learn">${learning === c.id ? 'Cancel' : 'Learn'}</button>${c.midiIn ? '<button data-act="nomidi">Clear</button>' : ''}`);
    m += f('Time of day', `<input type="time" step="1" data-k="clockAt" data-t="str" value="${esc(c.clockAt || '')}">${c.clockAt ? '<button data-act="noclock">Clear</button>' : ''}`);
    m += f('Timecode', `<input data-k="tcAt" data-t="str" value="${esc(c.tcAt || '')}" placeholder="hh:mm:ss:ff" style="width:120px">${c.tcAt ? '<button data-act="notc">Clear</button>' : ''}<span class="muted">${UI.show.settings.timecode?.source && UI.show.settings.timecode.source !== 'off' ? 'when incoming timecode passes this' : 'turn on timecode in Settings'}</span>`);
    m += f('If already playing', sel(c, 'second', [['nothing', 'Do nothing'], ['stop', 'Stop it'], ['restart', 'Start it again']]));
    m += '<p class="muted">These start the cue without moving the standby, in Show or Edit mode.</p>';
    return more('trig', 'Triggers' + (c.hotkey || c.midiIn || c.clockAt || c.tcAt ? ' •' : ''), m);
  }
  let camList = [];
  const loadCams = () => navigator.mediaDevices?.enumerateDevices().then(l => { const was = JSON.stringify(camList.map(d => d.deviceId + d.label)); camList = l.filter(d => d.kind === 'videoinput'); if (JSON.stringify(camList.map(d => d.deviceId + d.label)) !== was) UI.render(); }).catch(() => { });
  setTimeout(loadCams, 600);
  let micList = [];
  const loadMics = () => Sound.inputs().then(l => { const was = JSON.stringify(micList.map(d => d.deviceId + d.label)); micList = l; if (JSON.stringify(l.map(d => d.deviceId + d.label)) !== was) UI.render(); });
  setTimeout(loadMics, 500);

  function visual(c, show) {
    const v = c.visual;
    const sfs = show.settings.surfaces;
    let h = '<div class="sec"></div>';
    h += f('Shows', sel(c, 'visual.content', [['media', 'Video or picture'], ['text', 'Text'], ['colour', 'Black or colour'], ['spot', 'Spotlight']]));
    const on = Projection.surfacesOf(v).map(s => s.id);
    h += sfs.length > 1 ? f('Shows on', UI.boxTicks([c], 'boxes'), 'wide') : f('Shows on', sfs.length ? esc(Model.surfaceLabel(show, sfs[0])) : '<span class="muted">No boxes yet: open Projection</span>');
    if (on.length > 1) h += '<p class="muted">They all show it at the same time. The sound plays once, from this computer.</p>';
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
      h += f('Moves', sel(c, 'visual.textMotion', [['none', 'Stays still'], ['roll', 'Rolls up (credits)'], ['crawl', 'Crawls across (ticker)'], ['type', 'Types itself out']]));
      if (v.textMotion && v.textMotion !== 'none') h += f('One pass takes', num(c, 'visual.textTime', { min: 0.5, unit: 's', step: 0.5 }) + chk(c, 'visual.textLoop', 'Repeat'));
    }
    if (v.content === 'colour') h += f('Colour', col(c, 'visual.colour'));
    if (v.content === 'camera') {
      h += f('Camera', `<select data-k="visual.camDevice" data-t="str"><option value="">Computer’s default camera</option>${camList.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === v.camDevice ? 'selected' : ''}>${esc(d.label || 'Camera ' + d.deviceId.slice(0, 6))}</option>`).join('')}</select>${camList.some(d => d.label) ? '' : '<button data-act="camNames">Show names</button>'}`);
      h += f('Fit', sel(c, 'visual.fit', [['fit', 'Fit (whole picture)'], ['fill', 'Fill (crop edges)'], ['stretch', 'Stretch']]));
      h += `<p class="muted" style="margin-top:6px">Live video from a camera or capture device, until stopped. Chrome asks once to use the camera. Zoom, rotation and colour settings below work on it too.</p>`;
    }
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
    if (v.content === 'media' || v.content === 'camera') {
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
      h += more('frame', 'Geometry', m);
      let k = f('Brightness', pct(c, 'visual.bright', 0, 2, 0.01)) + f('Contrast', pct(c, 'visual.contrast', 0, 2, 0.01)) + f('Colour', pct(c, 'visual.sat', 0, 2, 0.01));
      k += f('Tint', `<label><input type="checkbox" data-act="tint" ${v.tint ? 'checked' : ''}> Tint</label>${v.tint ? col(c, 'visual.tint') : ''}`);
      if (v.tint) k += f('Tint amount', pct(c, 'visual.tintAmt', 0, 1, 0.01));
      k += f('Blur', rng(c, 'visual.blur', 0, 5, 0.1, 'num1'));
      k += f('Hue shift', rng(c, 'visual.hue', -180, 180, 1, 'deg'));
      k += f('Sepia', pct(c, 'visual.sepia', 0, 1, 0.01)) + f('Invert', pct(c, 'visual.invert', 0, 1, 0.01));
      k += f('Vignette', pct(c, 'visual.vignette', 0, 1, 0.01));
      k += f('', '<button data-act="resetlook">Reset colour and effects</button>');
      h += more('look', 'Colour & Effects', k);
      let sh = f('Shape', sel(c, 'visual.shape', [['none', 'Whole picture'], ['rounded', 'Rounded corners'], ['circle', 'Circle'], ['oval', 'Oval']]));
      sh += f('Trim top', pct(c, 'visual.crop.t', 0, 0.5, 0.005)) + f('Trim bottom', pct(c, 'visual.crop.b', 0, 0.5, 0.005));
      sh += f('Trim left', pct(c, 'visual.crop.l', 0, 0.5, 0.005)) + f('Trim right', pct(c, 'visual.crop.r', 0, 0.5, 0.005));
      sh += '<p class="muted">Trims cut the picture’s edges off (to hide a black bar or a logo); Circle and Oval ignore the trims.</p>';
      h += more('shape', 'Shape & Crop', sh);
    }
    h += '<div class="sec"></div>';
    h += f('Replaces', chk(c, 'visual.replace', on.length > 1 ? 'Fade out what else is on these screens' : 'Fade out what else is on this box') + '<span class="muted">over the fade in</span>');
    h += f('Opacity', rng(c, 'visual.opacity', 0, 1, 0.01, 'pct'));
    h += f('Fade in', num(c, 'visual.fadeIn', { min: 0, unit: 's' })) + f('Fade out', num(c, 'visual.fadeOut', { min: 0, unit: 's' }) + '<span class="muted">when stopped</span>');
    h += f('Clear after', num(c, 'visual.clearAfter', { min: 0, unit: 's' }) + '<span class="muted">0 = stays up</span>');
    return h;
  }

  // Changing one of these redraws the inspector (other fields appear or go)
  const RESHAPE = ['midi.mscCmd', 'tcAt', 'visual.textMotion', 'sound.route', 'mic.route', 'fade.changeLevels', 'fade.changeEq', 'fade.target', 'mode', 'midi.type', 'fade.changeView', 'armed', 'visual.drift.time', 'after', 'visual.content', 'visual.playSound', 'fade.stop', 'fade.changeSound', 'fade.changePicture', 'visual.spot.moveTime'];

  /* ---------- the waveform ---------- */
  const peaksCache = new Map();   // media id -> Float32Array of peaks
  let decoder = null;
  async function peaksOf(file) {
    if (peaksCache.has(file)) return peaksCache.get(file);
    const p = (async () => {
      const url = await Store.url(file); if (!url) return null;
      const buf = await (await fetch(url)).arrayBuffer();
      decoder = decoder || new OfflineAudioContext(1, 1, 44100);
      const ab = await decoder.decodeAudioData(buf);
      const N = 1000, out = new Float32Array(N), step = ab.length / N;
      for (let ch = 0; ch < ab.numberOfChannels; ch++) {
        const d = ab.getChannelData(ch);
        for (let i = 0; i < N; i++) { let m = 0; const a = Math.floor(i * step), b = Math.floor((i + 1) * step); for (let j = a; j < b; j += 4) { const v = Math.abs(d[j]); if (v > m) m = v; } if (m > out[i]) out[i] = m; }
      }
      return out;
    })().catch(e => { console.warn('waveform', e); return null; });
    peaksCache.set(file, p);
    return p;
  }
  function waveform(root, c) {
    const box = root.querySelector('[data-wave]'); if (!box) return;
    const cv = box.querySelector('canvas'), s = c.sound, dur = s.duration;
    let peaks = null, drag = null, lastPos = -1;
    const W = () => cv.clientWidth, H = 74;
    const tx = t => t / dur * W(), xt = x => clamp(x / W() * dur, 0, dur);
    const handles = () => {
      const l = [['start', s.start || 0, '#5FCF80'], ['end', s.end ?? dur, '#FF6B6B']];
      if (s.loopEnd != null) l.push(['loopStart', s.loopStart ?? s.start ?? 0, '#FFB020'], ['loopEnd', s.loopEnd, '#FFB020']);
      (s.moreLoops || []).forEach((x, i) => l.push(['ml' + i + 's', x.start, '#E9A0FF'], ['ml' + i + 'e', x.end, '#E9A0FF']));
      return l;
    };
    function draw(pos) {
      const dpr = devicePixelRatio || 1, w = W();
      cv.width = w * dpr; cv.height = H * dpr; cv.style.height = H + 'px';
      const g = cv.getContext('2d'); g.scale(dpr, dpr);
      g.fillStyle = '#16171A'; g.fillRect(0, 0, w, H);
      if (s.loopEnd != null) { g.fillStyle = 'rgba(255,176,32,.16)'; g.fillRect(tx(s.loopStart ?? s.start ?? 0), 0, tx(s.loopEnd) - tx(s.loopStart ?? s.start ?? 0), H); }
      for (const x of s.moreLoops || []) { g.fillStyle = 'rgba(233,160,255,.14)'; g.fillRect(tx(x.start), 0, tx(x.end) - tx(x.start), H); }
      if (peaks) {
        const a = tx(s.start || 0), b = tx(s.end ?? dur);
        for (let x = 0; x < w; x++) {
          const p = peaks[Math.floor(x / w * peaks.length)] || 0, hh = Math.max(1, p * (H - 8));
          g.fillStyle = x >= a && x <= b ? '#6F9BC4' : '#3A4552';
          g.fillRect(x, (H - hh) / 2, 1, hh);
        }
      } else { g.fillStyle = '#8E8C86'; g.font = '12px system-ui'; g.fillText('Reading the sound…', 8, H / 2 + 4); }
      for (const [k, t, col] of handles()) {
        const x = Math.round(tx(t)) + 0.5;
        g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
        g.fillStyle = col; const lab = { start: 'S', end: 'E', loopStart: '⟲', loopEnd: '⟳' }[k] || (k.endsWith('s') ? '⟲' : '⟳');
        const bx = k === 'end' || k === 'loopEnd' || /^ml\d+e$/.test(k) ? x - 14 : x; g.fillRect(bx, 0, 14, 14);
        g.fillStyle = '#1C1D20'; g.font = 'bold 10px system-ui'; g.fillText(lab, bx + 3.5, 10.5);
      }
      if (pos != null && pos >= 0) { g.fillStyle = '#fff'; g.fillRect(Math.round(tx(pos)), 0, 1, H); }
    }
    const playPos = () => { const r = Engine.runs.find(x => x.alive && x.cue === c && x.snd?.el); return r ? r.snd.el.currentTime : -1; };
    peaksOf(s.file).then(p => { peaks = p; draw(playPos()); });
    root._redraw = () => draw(playPos());
    draw(playPos());
    (function loop() {
      if (!cv.isConnected) return;
      const p = playPos();
      if (!drag && Math.abs(p - lastPos) > 0.02) { lastPos = p; draw(p); }
      requestAnimationFrame(loop);
    })();
    const setVal = (k, v) => {
      const st = s.start || 0, en = s.end ?? dur, ls = s.loopStart ?? st, le = s.loopEnd, gap = 0.05;
      if (k === 'start') v = clamp(v, 0, (Model.hasLoop(s) ? ls : en) - gap);
      if (k === 'end') v = clamp(v, (Model.hasLoop(s) ? le : st) + gap, dur);
      if (k === 'loopStart') v = clamp(v, st, le - gap);
      if (k === 'loopEnd') v = clamp(v, ls + gap, en);
      const ml = /^ml(\d+)([se])$/.exec(k);
      if (ml) {
        const x = s.moreLoops[+ml[1]], w = ml[2] === 's' ? 'start' : 'end';
        v = Math.round((w === 'start' ? clamp(v, st, x.end - gap) : clamp(v, x.start + gap, en)) * 100) / 100;
        x[w] = v; const inp = root.querySelector(`[data-k="sound.moreLoops.${ml[1]}.${w}"]`); if (inp) inp.value = v;
        return;
      }
      v = Math.round(v * 100) / 100;
      s[k] = k === 'end' && v >= dur - 0.01 ? null : v;
      const inp = root.querySelector(`[data-k="sound.${k}"]`); if (inp) inp.value = s[k] ?? '';
    };
    cv.addEventListener('pointerdown', e => {
      const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
      let best = null, bd = 9;
      for (const [k, t] of handles()) { const d = Math.abs(tx(t) - x); if (d < bd) { bd = d; best = k; } }
      if (!best) return;
      UI.snapshot(); drag = best; cv.setPointerCapture(e.pointerId); e.preventDefault();
    });
    cv.addEventListener('pointermove', e => {
      const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
      if (!drag) { let near = false; for (const [, t] of handles()) if (Math.abs(tx(t) - x) < 9) near = true; cv.style.cursor = near ? 'ew-resize' : 'default'; return; }
      setVal(drag, xt(x)); draw(playPos());
    });
    const up = () => { if (!drag) return; drag = null; UI.changed(false); };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  }

  function wire(root, c) {
    waveform(root, c);
    wireTimeline(root);
    root.addEventListener('click', e => {
      const t = e.target.closest('[data-tab]'); if (!t) return;
      activeTab = t.dataset.tab;
      root.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b === t));
      root.querySelectorAll('[data-pane]').forEach(p => p.hidden = p.dataset.pane !== activeTab);
      root._redraw?.();
    });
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
      if (k === 'fade.target' && v === '') v = null;
      if (k === 'clock' && v === '') v = null;
      if (k === 'ctl.target' && v === '') v = null;
      if (k === 'visual.camDevice') c.visual.camName = v ? el.selectedOptions[0].textContent : '';
      if (k === 'mic.device') c.mic.deviceName = v ? el.selectedOptions[0].textContent : '';
      if (k === 'midi.channel') v = clamp(Math.round(v) || 1, 1, 16);
      if (k === 'midi.a' || k === 'midi.b') v = clamp(Math.round(v) || 0, 0, 127);
      if (k.endsWith('plays') || k === 'sound.loopCount' || /moreLoops\.\d+\.count$/.test(k)) v = Math.max(0, Math.round(v));
      if (/\.matrix\./.test(k) || /^fade\.levels\./.test(k)) {
        const base = k.split('.').slice(0, 2).join('.');
        if (!Array.isArray(get(c, base))) set(c, base, base.endsWith('matrix') ? Model.defaultMatrix() : []);
        const arr = get(c, base), o = +k.split('.')[2];
        while (arr.length <= o) arr.push([null, null]);
        if (!Array.isArray(arr[o])) arr[o] = [null, null];
        if (v != null) v = clamp(v, -60, 10);
      }
      if ((k === 'sound.route' || k === 'mic.route') && v === 'custom') { const o = c.sound || c.mic; if (!o.matrix) o.matrix = Model.defaultMatrix(); }
      set(c, k, v);
      if (el.dataset.fmt) el.nextElementSibling.textContent = fmtVal(v, el.dataset.fmt);
      liveApply(c, k);
      const reshape = RESHAPE.includes(k);
      UI.changed(reshape);
    };
    root.addEventListener('input', e => { if (e.target.type !== 'checkbox' && e.target.tagName !== 'SELECT') onInput(e); });
    root.addEventListener('change', e => {
      if (e.target.dataset.actSel === 'movelist') {   // move a top-level cue to another cue list
        const to = +e.target.value, from = Model.listOf(UI.show, c.id);
        UI.snapshot(); from.splice(from.findIndex(x => x.id === c.id), 1); UI.show.lists[to].cues.push(c);
        toast('Moved to ' + UI.show.lists[to].name, 2500);
        if (Engine.standby === c.id) Engine.standby = UI.show.cues[0]?.id || null;
        return UI.changed(true);
      }
      if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') onInput(e);
    });
    // Hotkey: click the box, press a key
    root.addEventListener('keydown', e => {
      const hk = e.target.closest('[data-hotkey]'); if (!hk) return;
      if (e.key === 'Tab') return;
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'Delete') { UI.snapshot(); c.hotkey = ''; return UI.changed(true); }
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return toast('Use a single letter, number or symbol key.');
      const k = e.key.toLowerCase();
      if (Triggers.RESERVED.has(k)) return toast(`${Triggers.keyName(k)} is already used by Standby AV. Pick another key.`);
      const other = [...Model.all(UI.show)].map(([x]) => x).find(x => x.hotkey === k && x.id !== c.id);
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
      if (a === 'addloop') { UI.snapshot(); const s = c.sound, a0 = s.start || 0, b0 = s.end ?? s.duration; Object.assign(s, { loopStart: +(a0 + (b0 - a0) / 3).toFixed(2), loopEnd: +(a0 + (b0 - a0) * 2 / 3).toFixed(2), loopCount: 0 }); return UI.changed(true); }
      if (a === 'noloop') { UI.snapshot(); Object.assign(c.sound, { loopStart: null, loopEnd: null, moreLoops: [] }); return UI.changed(true); }
      if (a === 'nokey') { UI.snapshot(); c.hotkey = ''; return UI.changed(true); }
      if (a === 'moreloop') {
        UI.snapshot(); const s = c.sound, ls = Model.loops(s), last = ls[ls.length - 1], en = s.end ?? s.duration ?? (last.end + 4);
        const st = Math.min(last.end + 0.5, en - 0.2), ed = Math.min(st + Math.max(0.5, (en - st) / 2), en);
        (s.moreLoops = s.moreLoops || []).push({ start: +st.toFixed(2), end: +ed.toFixed(2), count: 0 }); return UI.changed(true);
      }
      if (a === 'delloop') { UI.snapshot(); c.sound.moreLoops.splice(+b.dataset.i, 1); return UI.changed(true); }
      if (a === 'eqflat') { UI.snapshot(); const o = c.sound || c.mic; Object.assign(o.eq, { low: 0, mid: 0, high: 0, midF: 1000 }); liveApply(c, (c.sound ? 'sound' : 'mic') + '.eq.low'); return UI.changed(true); }
      if (a === 'noclock') { UI.snapshot(); c.clockAt = ''; return UI.changed(true); }
      if (a === 'notc') { UI.snapshot(); c.tcAt = ''; return UI.changed(true); }
      if (a === 'light') { UI.snapshot(); const l = new Set(c.lights || []); if (b.checked) l.add(b.dataset.id); else l.delete(b.dataset.id); c.lights = [...l]; return UI.changed(false); }
      if (a === 'scriptsOn') { Engine.allowScripts(true); return UI.render(); }
      if (a === 'scriptTest') return Engine.playOnly(c.id);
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
      if (a === 'camNames') return navigator.mediaDevices.getUserMedia({ video: true }).then(st => { st.getTracks().forEach(t => t.stop()); loadCams(); }).catch(() => toast('Chrome didn’t allow the camera.'));
      if (a === 'centre') { UI.snapshot(); c.sound.pan = 0; liveApply(c, 'sound.pan'); return UI.changed(true); }
      if (a === 'resetview') { UI.snapshot(); Object.assign(c.visual, { zoom: 1, x: 0, y: 0, rotate: 0, flipH: false, flipV: false }); liveApply(c, 'visual.zoom'); return UI.changed(true); }
      if (a === 'resetlook') { UI.snapshot(); Object.assign(c.visual, { bright: 1, contrast: 1, sat: 1, tint: null, blur: 0, hue: 0, sepia: 0, invert: 0, vignette: 0 }); return UI.changed(true); }
      if (a === 'tint') { UI.snapshot(); c.visual.tint = b.checked ? '#3060FF' : null; return UI.changed(true); }
      if (a === 'boxes') return UI.tickBoxes([c], b.dataset.id, b.checked);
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
      const o = c.sound || c.mic;
      if (o && r.snd && /^(sound|mic)\.eq\./.test(k)) Sound.setEq(r.snd, o.eq);
      if (o && r.snd && /^(sound|mic)\.verb\./.test(k)) Sound.setVerb(r.snd, o.verb);
      if (o && r.snd && /^(sound|mic)\.matrix\./.test(k)) Sound.setMatrix(r.snd, o.matrix);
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
