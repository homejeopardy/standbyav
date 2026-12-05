/* Standby AV: copying shows between computers through a PRIVATE GitHub repository.
   shows/<show id>.json holds the cue list; media/<hash>.<ext> holds each sound, video and
   picture once (named by its contents, so a file is only uploaded once). The access key is
   a GitHub fine-grained token, kept only in this browser. */
'use strict';

const GH = (() => {
  const API = 'https://api.github.com';
  const LIMIT = 95e6;   // GitHub refuses files over 100 MB
  const cfg = () => { try { return JSON.parse(localStorage.getItem('sav-github') || '{}'); } catch (e) { return {}; } };
  const setCfg = c => localStorage.setItem('sav-github', JSON.stringify(c));
  const ready = () => !!(cfg().repo && cfg().token);
  const stamps = () => { try { return JSON.parse(localStorage.getItem('sav-github-saved') || '{}'); } catch (e) { return {}; } };
  const stamp = (id, info) => { const s = stamps(); s[id] = info; localStorage.setItem('sav-github-saved', JSON.stringify(s)); };

  async function gh(path, opts = {}) {
    const c = cfg();
    const r = await fetch(API + '/repos/' + c.repo + path, {
      method: opts.method || 'GET',
      headers: Object.assign({ Authorization: 'Bearer ' + c.token, 'X-GitHub-Api-Version': '2022-11-28',
        Accept: opts.raw ? 'application/vnd.github.raw' : 'application/vnd.github+json' }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    });
    if (r.status === 404 && opts.allow404) return null;
    if (!r.ok) {
      let msg = r.status + ' ' + r.statusText;
      try { msg = (await r.json()).message || msg; } catch (e) { }
      throw Object.assign(new Error(msg), { status: r.status });
    }
    return opts.raw ? r : r.status === 204 ? null : r.json();
  }

  function b64(blob) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
  }
  const b64text = s => { const b = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(bin); };

  function mediaIds(show) {
    const ids = new Set();
    for (const [c] of Model.all(show)) { if (c.sound?.file) ids.add(c.sound.file); if (c.visual?.file) ids.add(c.visual.file); if (c.midifile?.file) ids.add(c.midifile.file); }
    return [...ids];
  }
  async function listDir(dir) {
    const r = await gh('/contents/' + dir, { allow404: true });
    return Array.isArray(r) ? r : [];
  }

  async function save(show, progress) {
    await UI.saveNow();
    const have = new Set((await listDir('media')).map(f => f.name));
    const ids = mediaIds(show).filter(id => !have.has(id));
    const tooBig = [];
    let i = 0;
    for (const id of ids) {
      i++;
      const m = await Store.getMedia(id);
      if (!m) continue;
      if (m.size > LIMIT) { tooBig.push(m.name); continue; }
      progress(`Uploading ${m.name} (${i} of ${ids.length})…`);
      await gh('/contents/media/' + encodeURIComponent(id), { method: 'PUT', body: { message: 'Add ' + m.name, content: await b64(m.blob) } });
    }
    progress('Saving the cue list…');
    const path = '/contents/shows/' + show.id + '.json';
    const cur = await gh(path, { allow404: true });
    const s = stamps()[show.id];
    if (cur && s && cur.sha !== s.sha) {
      const remote = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(cur.content.replace(/\s/g, '')), ch => ch.charCodeAt(0))));
      if ((remote.modified || 0) > (show.modified || 0) &&
        !(await UI.confirmBox(`“${remote.name}” on GitHub was changed on another computer (${new Date(remote.modified).toLocaleString()}) after this copy. Replace it with this one?`))) throw new Error('Not saved');
    }
    const r = await gh(path, { method: 'PUT', body: { message: 'Save ' + show.name, content: b64text(JSON.stringify(show, null, 1)), sha: cur?.sha } });
    stamp(show.id, { sha: r.content.sha, at: Date.now() });
    return tooBig;
  }

  async function open(name, progress) {
    progress('Reading the show…');
    const f = await gh('/contents/shows/' + encodeURIComponent(name), {});
    const json = new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\s/g, '')), ch => ch.charCodeAt(0)));
    const show = Model.migrate(JSON.parse(json));
    const local = await Store.getShow(show.id);
    if (local && (local.modified || 0) > (show.modified || 0) &&
      !(await UI.confirmBox(`This browser’s copy of “${local.name}” is newer than GitHub’s. Replace it with GitHub’s copy?`))) { UI.openShow(local); return; }
    const ids = mediaIds(show);
    const missing = [];
    let i = 0;
    for (const id of ids) {
      i++;
      if (await Store.hasMedia(id)) continue;
      progress(`Downloading file ${i} of ${ids.length}…`);
      const r = await gh('/contents/media/' + encodeURIComponent(id), { raw: true, allow404: true });
      if (!r) { missing.push(id); continue; }
      const blob = await r.blob();
      const nm = [...Model.all(show)].map(([c]) => c.sound?.file === id ? c.sound.fileName : c.visual?.file === id ? c.visual.fileName : c.midifile?.file === id ? c.midifile.fileName : null).find(Boolean) || id;
      await Store.putMediaBlob(id, nm, new Blob([blob], { type: Media.typeFor((id.match(/\.[a-z0-9]+$/i) || [''])[0]) }));
    }
    await Store.putShow(show);
    stamp(show.id, { sha: f.sha, at: Date.now() });
    await UI.openShow(show);
    return missing;
  }

  /* ---------- the dialog ---------- */

  const dlg = $('#ghDlg'), body = $('#ghBody');
  $('#ghBtn').onclick = () => openDialog();

  function setupHtml() {
    const c = cfg();
    return `<p>Shows are copied through a <b>private</b> GitHub repository. Set this up once on each computer:</p>
      <ol style="color:var(--dim);padding-left:20px;margin:0 0 12px;line-height:1.6">
        <li>On github.com, create a new <b>private</b> repository (for example <code>standbyav-shows</code>).</li>
        <li>Make a fine-grained token: Settings → Developer settings → Fine-grained tokens → Generate. Repository access: only that repository. Permissions: <b>Contents: Read and write</b>.</li>
        <li>Paste both here.</li></ol>
      <div class="insp">
        <div class="f"><span>Repository</span><div class="in"><input id="ghRepo" value="${esc(c.repo || 'homejeopardy/standbyav-shows')}" style="flex:1"></div></div>
        <div class="f"><span>Token</span><div class="in"><input id="ghToken" type="password" value="${esc(c.token || '')}" placeholder="github_pat_…" style="flex:1" autocomplete="off"></div></div>
      </div>
      <div class="insp"><div class="acts"><button class="on" id="ghConnect">Connect</button>${ready() ? '<button id="ghCancel">Cancel</button>' : ''}</div></div>
      <p class="muted" style="margin-top:10px;font-size:12.5px">The token stays in this browser. Anyone using this computer’s Chrome profile could use it, so give it access to that one repository only.</p>`;
  }

  async function openDialog(want) {
    dlg.showModal();
    if (!ready()) return showSetup();
    body.innerHTML = '<p>Loading…</p>';
    let shows;
    try { shows = await listDir('shows'); }
    catch (e) { body.innerHTML = `<p class="warn">Couldn’t reach the repository: ${esc(e.message)}</p>` + setupHtml(); wireSetup(); return; }
    const cur = UI.show;
    const items = await Promise.all(shows.filter(f => f.name.endsWith('.json')).map(async f => {
      const local = await Store.getShow(f.name.replace(/\.json$/, ''));
      return { file: f.name, label: local?.name || f.name.replace(/\.json$/, ''), local: !!local };
    }));
    body.innerHTML = `${cur && want !== 'open' ? `<p><button class="on" id="ghSave">Save “${esc(cur.name)}” to GitHub</button></p>` : ''}
      <div class="h">SHOWS ON GITHUB</div>
      ${items.length ? items.map(it => `<div class="showrow" data-file="${esc(it.file)}"><b>${esc(it.label)}</b><small>${it.local ? 'also in this browser' : ''}</small><button>Open</button></div>`).join('') : '<p>None yet. Open a show and save it here.</p>'}
      <p id="ghProg" class="muted"></p>
      <p class="muted" style="font-size:12.5px">${esc(cfg().repo)} · <a href="#" id="ghChange" style="color:inherit">change</a></p>`;
    const sb = $('#ghSave');
    if (sb) sb.onclick = async () => {
      sb.disabled = true;
      try {
        const big = await save(cur, t => $('#ghProg').textContent = t);
        $('#ghProg').textContent = 'Saved to GitHub.' + (big.length ? ` Not uploaded (over 95 MB): ${big.join(', ')}. Copy those to the other computer yourself.` : '');
        UI.saveNow(); toast('Saved to GitHub');
      } catch (e) { $('#ghProg').textContent = 'Not saved: ' + e.message; }
      sb.disabled = false;
    };
    $$('#ghBody .showrow').forEach(r => r.onclick = async () => {
      try {
        const missing = await open(r.dataset.file, t => $('#ghProg').textContent = t);
        dlg.close();
        if (missing?.length) toast(`${missing.length} file${missing.length > 1 ? 's' : ''} weren’t on GitHub (too big?). Those cues show “missing file”.`, 6000);
      } catch (e) { $('#ghProg').textContent = 'Couldn’t open it: ' + e.message; }
    });
    $('#ghChange').onclick = e => { e.preventDefault(); showSetup(); };
  }

  function showSetup() { body.innerHTML = setupHtml(); wireSetup(); }
  function wireSetup() {
    $('#ghConnect').onclick = async () => {
      const repo = $('#ghRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, ''), token = $('#ghToken').value.trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) return toast('Fill in the repository (owner/name) and the token.');
      setCfg({ repo, token });
      try {
        const info = await fetch(API + '/repos/' + repo, { headers: { Authorization: 'Bearer ' + token } }).then(r => r.ok ? r.json() : Promise.reject(new Error(r.status === 404 ? 'repository not found, or the token can’t see it' : 'GitHub said ' + r.status)));
        if (!info.private) toast('Warning: that repository is public. Make it private on GitHub.', 6000);
        openDialog();
      } catch (e) { toast('Couldn’t connect: ' + e.message, 5000); }
    };
    const cb = $('#ghCancel'); if (cb) cb.onclick = () => openDialog();
  }

  function lastSaved(id) {
    const s = stamps()[id]; if (!s) return '';
    const m = Math.round((Date.now() - s.at) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : new Date(s.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  }

  return { openDialog, save, open, lastSaved, savedAt: id => stamps()[id]?.at || 0, get ready() { return ready(); } };
})();
