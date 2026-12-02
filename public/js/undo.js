// Undo / redo for a whole case or project, by keeping copies of it as it was before each change.
// Every change in the app goes through save(), so save() calls history.saved() and that is the only
// place a step is recorded. Quick changes in a row (dragging a slider, several saves from one
// click) become one step.

const MAX_STEPS = 40;
const MAX_BYTES = 60e6; // all the kept copies together (characters, roughly bytes)
const GROUP_MS = 900;

// Puts `src` into `dst` without replacing objects that are still the same thing (same id), so the
// parts of the app holding on to a file, a Short or a part of the story keep working after an undo.
function patch(dst, src) {
  for (const k of Object.keys(dst)) if (!(k in src)) delete dst[k];
  for (const [k, v] of Object.entries(src)) dst[k] = merge(dst[k], v);
  return dst;
}
const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
function merge(old, v) {
  if (isObj(old) && isObj(v)) return patch(old, v);
  if (Array.isArray(old) && Array.isArray(v)) {
    const byId = new Map(old.filter(x => isObj(x) && x.id != null).map(x => [x.id, x]));
    const next = v.map(x => (isObj(x) && x.id != null && byId.has(x.id) ? patch(byId.get(x.id), x) : x));
    old.length = 0;
    old.push(...next);
    return old;
  }
  return v;
}

export function makeHistory({ get, paused = () => false }) {
  let undo = [], redo = [], last = null, lastAt = 0, ownerId = null;
  const size = () => undo.reduce((n, s) => n + s.length, 0) + redo.reduce((n, s) => n + s.length, 0);
  const trim = () => { while (undo.length > MAX_STEPS || (undo.length > 1 && size() > MAX_BYTES)) undo.shift(); };
  const snap = () => { const p = get(); return p ? JSON.stringify(p) : null; };

  return {
    // a case or project was opened: start fresh from how it is now
    reset() { undo = []; redo = []; last = snap(); lastAt = 0; const p = get(); ownerId = p && p.id; },
    // called after every save
    saved() {
      const p = get();
      if (!p) return;
      if (p.id !== ownerId) return this.reset();
      const now = snap();
      if (now === last) return;
      if (!paused() && last && Date.now() - lastAt > GROUP_MS) { undo.push(last); redo = []; trim(); }
      if (paused()) { undo = []; redo = []; } // analysis is changing the case on its own: undo starts over afterwards
      last = now;
      lastAt = Date.now();
    },
    canUndo: () => undo.length > 0,
    canRedo: () => redo.length > 0,
    // returns true when something changed; the caller then saves and redraws
    step(back) {
      const from = back ? undo : redo, to = back ? redo : undo;
      if (!from.length) return false;
      const p = get();
      const cur = snap();
      to.push(cur);
      const prev = from.pop();
      patch(p, JSON.parse(prev));
      last = prev;
      lastAt = 0;
      return true;
    },
  };
}

// Ctrl+Z / Cmd+Z undoes, Ctrl+Shift+Z / Ctrl+Y redoes. While typing in a box, the box's own undo
// is used instead.
export function undoKeys(handler) {
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    const back = k === 'z' && !e.shiftKey;
    const fwd = (k === 'z' && e.shiftKey) || k === 'y';
    if (!back && !fwd) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(textarea|select)$/i.test(t.tagName) ||
      (t.tagName === 'INPUT' && !/^(checkbox|radio|range|button|submit|color|file)$/i.test(t.type)))) return;
    if (handler(back) !== false) e.preventDefault();
  });
}

let toastTimer = null;
export function toast(msg) {
  let el = document.getElementById('undoToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'undoToast';
    el.className = 'undo-toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
}
