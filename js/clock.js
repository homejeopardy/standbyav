/* Standby AV: the show clock.
   The show has sections in order (Preshow, Act 1, Intermission, Act 2…), kept in
   show.settings.clock.sections. During a performance the clock counts up the whole show and
   the current section. A section starts when you press Next (in the side panel or on the deck)
   or when a cue set to start it is GOne. A section marked as a break also counts down its
   length. The running times are kept in this browser, so a reload mid-show doesn't lose them. */
'use strict';

const Clock = (() => {
  const listeners = new Set();
  const emit = () => listeners.forEach(f => f());
  const show = () => Engine.show;
  const sections = () => show()?.settings.clock?.sections || [];
  const key = () => 'sav-clock-' + show()?.id;
  let run = null;   // { idx, starts: [ms per section index], ended: ms|null }

  function defaults() {
    return { sections: [
      { id: uid(), name: 'Preshow', brk: false, length: 0 },
      { id: uid(), name: 'Act 1', brk: false, length: 0 },
      { id: uid(), name: 'Intermission', brk: true, length: 15 },
      { id: uid(), name: 'Act 2', brk: false, length: 0 }
    ] };
  }
  function load() {
    try { run = JSON.parse(localStorage.getItem(key()) || 'null'); } catch (e) { run = null; }
    if (!run || !Array.isArray(run.starts)) run = { idx: -1, starts: [], ended: null };
    emit();
  }
  function save() { try { localStorage.setItem(key(), JSON.stringify(run)); } catch (e) { } emit(); }

  function begin(i) {
    const n = sections().length;
    if (i < 0 || i >= n) return;
    if (!run) load();
    run.idx = i; run.starts[i] = Date.now(); run.ended = null;
    for (let j = i + 1; j < n; j++) run.starts[j] = null;   // later sections haven't happened yet
    save();
  }
  /** Next section; after the last one, the show is over and the clock stops. */
  function next() {
    if (!show()) return;
    if (!run) load();
    if (run.ended) return;
    if (run.idx + 1 < sections().length) begin(run.idx + 1);
    else if (run.idx >= 0) { run.ended = Date.now(); save(); }
  }
  function startSection(id) { const i = sections().findIndex(s => s.id === id); if (i >= 0 && !(run && run.idx === i && !run.ended)) begin(i); }
  function reset() { run = { idx: -1, starts: [], ended: null }; save(); }

  /** Everything the panel and the deck show. Times in whole seconds. */
  function view() {
    const list = sections();
    if (!run) load();
    const t = run.ended || Date.now();
    const first = run.starts.find(x => x != null);
    const cur = list[run.idx];
    const v = {
      sections: list.map((s, i) => {
        const a = run.starts[i];
        const b = i === run.idx && !run.ended ? t : (run.starts.slice(i + 1).find(x => x != null) ?? (i === run.idx ? run.ended : null));
        return { id: s.id, name: s.name, brk: !!s.brk, state: i === run.idx && !run.ended ? 'now' : a != null ? 'done' : 'later', secs: a != null && b != null ? Math.floor((b - a) / 1000) : null };
      }),
      idx: run.idx, started: first != null, ended: !!run.ended,
      total: first != null ? Math.floor((t - first) / 1000) : 0,
      name: cur ? cur.name : '', section: cur && run.starts[run.idx] != null ? Math.floor((t - run.starts[run.idx]) / 1000) : 0,
      brk: !!(cur && cur.brk && !run.ended), left: null,
      next: list[run.idx + 1]?.name || ''
    };
    if (v.brk) v.left = Math.round((cur.length || 0) * 60) - v.section;
    return v;
  }

  return { defaults, load, next, startSection, reset, view, sections, onChange: f => listeners.add(f) };
})();

/** m:ss or h:mm:ss */
function hms(s) {
  const neg = s < 0; s = Math.abs(Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return (neg ? '−' : '') + (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
