// Shorts: 30 to 60 second vertical videos cut from the case footage that is already analyzed.
// Picking the moments is free: it uses the analysis the app already has (each moment's importance,
// kind and key quote, and how much is said), no AI and nothing uploaded again.
//
// Saved on the case as c.shorts = [{ id, title, why, hook, intro, clips: [{ id, type: 'clip', file,
// start, end, label }], frame: { mode: 'big' | 'fill' }, narr }]. A Short is built and exported in
// the Final video tab like the long video (see shortView in footage.js).

import { wholeSentences, snap, label, usableFiles } from './story.js';
import { addFiles, casePhotoItem, stripHtml, fillThumbs, openTrim } from './media.js';
import { linesBetween, linesHtml, applyLineEdit } from './lines.js';
import { initSocial, postHtml, wireSocialList, refreshSocial } from './social.js';

const $ = id => document.getElementById(id);
let X = null;
export function initShorts(helpers) {
  X = helpers; wire();
  initSocial({ ...X, rerender: function again() {
    if ($('ctab-shorts').classList.contains('hidden')) return;
    // never redraw under someone typing
    const a = document.activeElement;
    if (a && $('shortsList').contains(a) && /^(INPUT|TEXTAREA)$/.test(a.tagName) && a.type !== 'checkbox' && a.type !== 'radio') { clearTimeout(again.t); again.t = setTimeout(again, 1500); return; }
    renderShorts();
  }, clipsText: sh => sh.clips.map(k => { const f = X.fileById(k.file); return f ? clipText(f, k.start, k.end) : ''; }).join('\n') });
  wireSocialList($('shortsList'), id => shorts(X.cur()).find(x => x.id === id));
}
export { refreshSocial };

const MIN = 30, MAX = 60;
// a TikTok tells the whole case: over 1 minute (TikTok only pays on those) and up to about 3
const TT_MIN = 61, TT_MAX = 200;
const isTT = sh => sh.platform === 'tiktok';
const KIND = { reveal: 3, emotional: 2.5, action: 2, dialogue: 1.5, context: 0 };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const shorts = c => (c.shorts = c.shorts || []);
const mediaLen = list => (list || []).reduce((d, it) => d + (it.kind === 'video' ? (it.len || 5) : 3.5), 0);
const spoken = t => ((t || '').trim() ? t.trim().split(/\s+/).length / 2.6 + 0.8 : 0);
const lengthOf = sh => sh.clips.reduce((n, k) => n + Math.max(0, k.end - k.start) + spoken(k.setup), 0) + spoken(sh.intro) + spoken(sh.outro)
  + mediaLen(sh.startMedia) + mediaLen(sh.endMedia);
const editLines = new Set();

// How much is said in a stretch of a file (words a second), from the transcript
function talk(f, a, b) {
  const u = (f.transcript && f.transcript.utterances) || [];
  let words = 0;
  for (const x of u) if (x.e > a && x.s < b) words += (x.text || '').split(/\s+/).length * Math.min(1, (Math.min(b, x.e) - Math.max(a, x.s)) / Math.max(0.1, x.e - x.s));
  return words / Math.max(1, b - a);
}

const sensitive = (f, a, b) => ((f.analysis && f.analysis.sensitive) || []).some(s => s.start < b && s.end > a);

// Ranks every analyzed moment and turns the best ones into 30 to 60 second Shorts
async function findMoments(c, count) {
  const cands = [];
  for (const f of c.files || []) {
    if (f.type !== 'video' || !f.analysis || f.status !== 'done') continue;
    const ms = [...(f.analysis.moments || [])].filter(m => m.end > m.start).sort((a, b) => a.start - b.start);
    for (const m of ms) {
      if (sensitive(f, m.start, m.end)) continue; // graphic or private: not for Shorts
      const score = (m.importance || 1) * 2 + (KIND[m.kind] || 1) + (m.quote ? 1 : 0) + Math.min(2, talk(f, m.start, m.end));
      cands.push({ f, m, ms, score });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const picked = [];
  const perFile = new Map();
  const used = [];
  // first round: at most 2 per file, so the Shorts cover different recordings; then fill up
  for (const limit of [2, Infinity]) for (const cd of cands) {
    if (picked.length >= count) break;
    const { f, m, ms } = cd;
    if ((perFile.get(f.id) || 0) >= limit || picked.some(p => p.from === cd)) continue;
    // grow the moment to at least 30 seconds: join the moments right after it, then add a little around it
    let a = m.start, b = m.end;
    for (const n of ms) if (n.start > m.start && n.start <= b + 6 && b - a < MIN && !sensitive(f, n.start, n.end)) b = Math.max(b, Math.min(n.end, a + MAX));
    if (b - a < MIN) { const need = MIN - (b - a); a = Math.max(0, a - need * 0.3); b = Math.min(f.duration || b + need, b + need * 0.7 + 2); }
    if (b - a > MAX) b = a + MAX;
    // start and end on whole sentences (stays within 62 seconds)
    const w = await wholeSentences(f, a, b).catch(() => ({ start: a, end: b }));
    if (w.end - w.start <= MAX + 2) { a = w.start; b = w.end; }
    if (b - a < MIN - 5 || sensitive(f, a, b)) continue;
    if (used.some(u => u.f === f.id && u.a < b && u.b > a)) continue; // overlaps a Short already picked
    used.push({ f: f.id, a, b });
    perFile.set(f.id, (perFile.get(f.id) || 0) + 1);
    const quote = String(m.quote || '').trim();
    picked.push({
      from: cd,
      id: uid(),
      title: m.title || 'Short',
      why: `${m.kind ? m.kind[0].toUpperCase() + m.kind.slice(1) : 'Key'} moment, importance ${m.importance || '?'}/5${quote ? ', with a strong line' : ''}.`,
      hook: quote && quote.length <= 90 ? `"${quote}"` : m.title || '',
      intro: '',
      introDraft: m.description || '',
      clips: [{ id: uid(), type: 'clip', file: f.id, start: Math.round(a * 10) / 10, end: Math.round(b * 10) / 10, label: m.title || '' }],
      frame: { mode: 'big' },
      narr: {},
    });
  }
  return picked.map(({ from, ...sh }) => sh);
}

// A button to blur faces in the footage that plays while she narrates a part of the Short
// (part ids match shortView in footage.js: intro sh.id+'n', before a clip sh.id+'k'+clip id, ending sh.id+'o')
function narrFaces(sh, partId, under) {
  const u = under[partId];
  if (!u || !u.f || u.f.type !== 'video') return '';
  const n = X.blurredIn(u.f, u.a, u.b);
  return `<button class="btn ghost small sc-narrfaces" data-sa="nfaces" data-part="${partId}" type="button" title="Blur faces in the footage that plays while you say this part (${X.fmtH(u.a)} to ${X.fmtH(u.b)} of ${X.esc(u.f.path || u.f.name)})">${n ? `Blurred faces under this narration (${n})` : 'Blur faces under this narration'}</button>`;
}

// Your own photos or videos in place of the footage the app picked (under a narration part, or over a clip)
function ownBlock(sh, list, field, title, hint, casePhotos) {
  const items = list || [];
  return `<details class="seg-vis short-own" ${items.length ? 'open' : ''}><summary>${title}${items.length ? ` (${items.length})` : ''}</summary>
    ${stripHtml(items, sh.id + '|' + field, casePhotos, hint, 0)}</details>`;
}
const allMedia = sh => [...(sh.startMedia || []), ...(sh.endMedia || []), ...(sh.introMedia || []), ...(sh.outroMedia || []),
  ...sh.clips.flatMap(k => [...(k.media || []), ...(k.setupMedia || [])])];

// Everything she records, in the order it plays (one audio file; the app finds each part)
const scriptParts = sh => [sh.intro, ...(isTT(sh) ? sh.clips.map(k => k.setup) : []), sh.outro].map(x => (x || '').trim()).filter(Boolean);

// ---------- TikTok: the whole case in one video ----------
async function makeTikTok() {
  const c = X.cur();
  if (!c) return;
  const files = usableFiles(c).filter(f => f.status === 'done' || f.analysis);
  if (!files.length) return alert('Analyze the videos and audio first (Files tab).');
  if (!c.master) return alert('Build the case research first (Research tab). The TikTok is built from it.');
  const old = shorts(c).filter(isTT);
  if (old.length && !confirm(`This case already has ${old.length === 1 ? 'a TikTok' : old.length + ' TikToks'}. Make another one? (The current one stays; delete it if you don't need it.)`)) return;
  const b = $('shortsTikTok');
  b.disabled = true; b.textContent = 'Writing the TikTok…';
  $('shortsNote').textContent = 'Picking the footage and writing the full script. This takes about 30 seconds.';
  try {
    const sens = (f, m) => ((f.analysis.sensitive || []).some(x => x.start < m.end && x.end > m.start));
    const segs = (c.story && c.story.segments) || [];
    const storyText = segs.filter(x => !x.hidden).map(x => x.type === 'narration' ? x.text : x.setup || '').filter(Boolean).join('\n');
    const r = await X.api('case/tiktok', {
      title: c.title, context: X.contextText(c), targetSec: +$('tiktokLen').value || 150, story: storyText,
      research: { overview: c.master.overview, story_beats: (c.master.story_beats || []).map(x => ({ title: x.title, description: x.description })) },
      files: files.map(f => ({
        id: f.id, name: label(f), type: f.type, duration: f.duration, camera: f.analysis.camera, speakers: X.speakerMap(f), summary: f.analysis.summary,
        moments: (f.analysis.moments || []).map(m => ({ start: m.start, end: m.end, importance: m.importance, title: m.title, description: m.description, quote: m.quote, sensitive: sens(f, m) })),
      })),
    });
    const res = r.result || {};
    const sh = {
      id: uid(), platform: 'tiktok',
      title: res.title || `${c.title} (TikTok)`,
      why: 'TikTok: tells the whole case on its own, no need to go to YouTube.',
      notes: res.notes || [],
      hook: res.hook || '', intro: res.intro || '', outro: res.outro || '',
      clips: res.clips.map(k => snap(X.fileById(k.file), { id: uid(), type: 'clip', file: k.file, start: k.start, end: k.end, label: k.label || '', setup: k.setup || '' })),
      frame: { mode: 'big' }, narr: {}, postTo: { tiktok: true }, edited: true,
    };
    c.shorts = [sh, ...shorts(c)];
    await X.save();
    renderShorts();
    if (X.refreshUsage) X.refreshUsage();
  } catch (e) { alert('Making the TikTok failed: ' + e.message); }
  finally { b.disabled = false; b.textContent = 'Make a TikTok of the whole case'; $('shortsNote').textContent = ''; }
}

// ---------- the list ----------
export function renderShorts() {
  const c = X.cur();
  if (!c) return;
  const list = shorts(c);
  const casePhotos = c.files.filter(f => f.type === 'photo');
  $('shortsList').innerHTML = list.map((sh, i) => {
    const len = lengthOf(sh);
    const tt = isTT(sh);
    const [lo, hi] = tt ? [TT_MIN, TT_MAX] : [MIN, MAX];
    const ok = len >= lo && len <= hi;
    const n = tt ? list.filter(isTT).indexOf(sh) + 1 : list.filter(x => !isTT(x)).indexOf(sh) + 1;
    const words = scriptParts(sh).join(' ').split(/\s+/).filter(Boolean).length;
    let under = {};
    try { under = X.shortFootage ? X.shortFootage(sh) : {}; } catch (e) { /* no footage worked out yet */ }
    return `<li class="short-card${tt ? ' tiktok' : ''}" data-sh="${sh.id}">
      <div class="short-head">
        <span class="short-pf ${tt ? 'tt' : 'yt'}">${tt ? 'TikTok' : 'YouTube Short'} ${n}</span>
        <input data-sf="title" value="${X.esc(sh.title || '')}" aria-label="Title">
        <span class="short-len ${ok ? 'ok' : 'bad'}" title="${tt ? 'TikToks: over 1 minute (TikTok only pays on those), up to about 3' : 'Shorts should be 30 to 60 seconds'}">${X.fmtH(len)}${ok ? '' : len < lo ? ' · too short' : ' · too long'}</span>
      </div>
      ${sh.why ? `<div class="short-why muted small-text">${X.esc(sh.why)}</div>` : ''}
      ${(sh.notes || []).length ? `<div class="short-why small-text"><strong>Check before recording:</strong> ${X.esc(sh.notes.join(' · '))}</div>` : ''}
      <div class="short-fields">
        <label class="small-text">On-screen hook (first 4 seconds, top of the screen)<input data-sf="hook" value="${X.esc(sh.hook || '')}" placeholder="A short line that makes people stay"></label>
        <label class="small-text">${tt ? 'Your opening to record (plays first; the first sentence is the spoken hook)' : 'Your intro to record (plays first, over the footage with its sound off)'}<textarea data-sf="intro" rows="3" placeholder="${X.esc(sh.introDraft ? 'Idea: ' + sh.introDraft : 'Leave empty for footage only')}">${X.esc(sh.intro || '')}</textarea>
        ${(sh.introMedia || []).length ? '' : narrFaces(sh, sh.id + 'n', under)}</label>
        ${tt ? '' : `<label class="small-text">Your ending to record (plays after the clip, over the footage that follows with its sound off)<textarea data-sf="outro" rows="3" placeholder="What happened next, in 2 or 3 sentences">${X.esc(sh.outro || '')}</textarea>${(sh.outroMedia || []).length ? '' : narrFaces(sh, sh.id + 'o', under)}</label>`}
      </div>
      <div class="short-owns">${ownBlock(sh, sh.introMedia, 'introMedia', 'Your photos or videos instead of the footage under the intro', 'Shown while you say the intro, in place of the footage. Videos play quietly under your voice.', casePhotos)}
        ${tt ? '' : ownBlock(sh, sh.outroMedia, 'outroMedia', 'Your photos or videos instead of the footage under the ending', 'Shown while you say the ending, in place of the footage. Videos play quietly under your voice.', casePhotos)}</div>
      ${scriptParts(sh).length ? `<div class="short-rec small-text muted">${tt
        ? `Full script: ${words} words, about ${X.fmtH(words / 2.6)} of narration. Record it all in one go (one audio file, a short pause between the parts), then upload it in "Preview and export": the app finds where each part is.`
        : 'Record the intro and the ending in one go (one audio file, with a short pause between them), then upload it in "Preview and export": the app finds where each part is.'}
        <button class="btn ghost small" data-sa="copy" type="button">${tt ? 'Copy the full script' : 'Copy both to record'}</button></div>` : ''}
      <details class="seg-vis short-media" ${(sh.startMedia || []).length ? 'open' : ''}><summary>Photos or videos at the start${(sh.startMedia || []).length ? ` (${sh.startMedia.length})` : ''}</summary>
        ${stripHtml(sh.startMedia || [], sh.id + '|startMedia', casePhotos, 'Shown first, before your intro. Photos 3.5 seconds each; videos play with their sound.', 0)}
      </details>
      ${sh.clips.map((k, j) => {
        const f = X.fileById(k.file);
        return `${tt ? `<label class="small-text sc-setup">Your narration before clip ${j + 1}<textarea data-skt="setup" data-k="${j}" rows="2" placeholder="Leave empty to go straight into the clip">${X.esc(k.setup || '')}</textarea>${(k.setupMedia || []).length ? '' : narrFaces(sh, sh.id + 'k' + k.id, under)}</label>
        ${ownBlock(sh, k.setupMedia, 'setup:' + k.id, 'Your photos or videos instead of the footage under this narration', 'Shown while you say this part, in place of the footage. Videos play quietly under your voice.', casePhotos)}` : ''}
        <div class="short-clip" data-k="${j}">
          <div class="sc-file muted">${tt ? `<strong>Clip ${j + 1}${k.label ? ': ' + X.esc(k.label) : ''}</strong> · ` : ''}${X.esc(f ? f.path || f.name : 'missing file')}</div>
          Start <button class="btn ghost small" data-sa="nudge" data-edge="start" data-d="-5" type="button">−5s</button><button class="btn ghost small" data-sa="nudge" data-edge="start" data-d="-1" type="button">−1s</button>
          <input data-sk="start" value="${X.fmtH(k.start)}"><button class="btn ghost small" data-sa="nudge" data-edge="start" data-d="1" type="button">+1s</button><button class="btn ghost small" data-sa="nudge" data-edge="start" data-d="5" type="button">+5s</button>
          &nbsp; End <button class="btn ghost small" data-sa="nudge" data-edge="end" data-d="-5" type="button">−5s</button><button class="btn ghost small" data-sa="nudge" data-edge="end" data-d="-1" type="button">−1s</button>
          <input data-sk="end" value="${X.fmtH(k.end)}"><button class="btn ghost small" data-sa="nudge" data-edge="end" data-d="1" type="button">+1s</button><button class="btn ghost small" data-sa="nudge" data-edge="end" data-d="5" type="button">+5s</button>
          <button class="btn ghost small" data-sa="sentence" type="button">Finish the sentence</button>
          <button class="btn ghost small" data-sa="faces" type="button">${X.blurredIn(f, k.start, k.end) ? 'Blurred faces (' + X.blurredIn(f, k.start, k.end) + ')' : 'Blur faces'}</button>
          ${f && f.transcript ? `<button class="btn ghost small" data-sa="lines" type="button">${editLines.has(k.id) ? 'Done editing lines' : 'Edit lines (who said what)'}</button>` : ''}
          ${sh.clips.length > 1 ? '<button class="btn ghost small" data-sa="delclip" type="button" title="Remove this clip">✕</button>' : ''}
          ${f && editLines.has(k.id) ? `<div class="tl-box short-lines" data-lines-for="${f.id}">${linesHtml(f, linesBetween(f, k.start, k.end))}</div>` : ''}
          ${ownBlock(sh, k.media, 'clip:' + k.id, (k.media || []).length ? 'Your photos or videos are shown instead of this clip' : 'Show your photos or videos instead of this clip', `Shown for the ${Math.round(k.end - k.start)} seconds of this clip in place of its picture; the clip's sound and captions keep playing. Remove them all to bring the clip's picture back.`, casePhotos)}
        </div>`;
      }).join('')}
      ${tt ? `<div class="short-fields"><label class="small-text">Your ending to record (how the case ended: charges, verdict, sentence)<textarea data-sf="outro" rows="4" placeholder="How the case ended">${X.esc(sh.outro || '')}</textarea>${(sh.outroMedia || []).length ? '' : narrFaces(sh, sh.id + 'o', under)}</label>
        ${ownBlock(sh, sh.outroMedia, 'outroMedia', 'Your photos or videos instead of the footage under the ending', 'Shown while you say the ending, in place of the footage. Videos play quietly under your voice.', casePhotos)}</div>` : ''}
      <details class="seg-vis short-media" ${(sh.endMedia || []).length ? 'open' : ''}><summary>Photos or videos at the end${(sh.endMedia || []).length ? ` (${sh.endMedia.length})` : ''}</summary>
        ${stripHtml(sh.endMedia || [], sh.id + '|endMedia', casePhotos, 'Shown after the clip. Photos 3.5 seconds each; videos play with their sound.', 0)}
      </details>
      ${postHtml(c, sh)}
      <div class="short-actions">
        <button class="btn primary" data-sa="open" type="button">Preview and export</button>
        <button class="btn ghost" data-sa="delete" type="button">Delete</button>
      </div>
    </li>`;
  }).join('');
  $('shortsNote').textContent = list.length ? `${list.length} Short${list.length === 1 ? '' : 's'}.` : '';
  $('shortsIntros').classList.toggle('hidden', !list.some(x => !isTT(x)));
  for (const inp of $('shortsList').querySelectorAll('input[type=file][data-media-add], input[type=file][data-media-replace]')) inp.onchange = onMedia;
  fillThumbs($('shortsList'), list.flatMap(allMedia));
}

// ---------- intros to record ----------
function clipText(f, a, b) {
  const names = X.speakerMap(f);
  return linesBetween(f, a, b).map(({ u }) => `${names[u.sp] || 'Speaker ' + u.sp}: ${u.text}`).join('\n');
}
async function writeIntros() {
  const c = X.cur();
  const list = shorts(c).filter(sh => !isTT(sh));
  const todo = list.filter(sh => !(sh.intro || '').trim() || !(sh.outro || '').trim());
  const which = todo.length ? todo : list;
  if (!todo.length && !confirm('Every Short already has an intro and an ending. Write new ones for all of them? (Your current ones are replaced.)')) return;
  const b = $('shortsIntros'); b.disabled = true; b.textContent = 'Writing the narration…';
  try {
    const body = {
      title: c.title, context: X.contextText(c),
      shorts: which.map(sh => ({ id: sh.id, title: sh.title, description: sh.introDraft || sh.why || '', transcript: sh.clips.map(k => { const f = X.fileById(k.file); return f ? clipText(f, k.start, k.end) : ''; }).join('\n') })),
    };
    const r = await X.api('case/short-intros', body);
    let n = 0;
    for (const sh of which) {
      const x = r.intros && r.intros[sh.id];
      if (!x) continue;
      // fills what's empty (or everything, when rewriting all)
      const all = !todo.length;
      if (x.intro && (all || !(sh.intro || '').trim())) sh.intro = x.intro;
      if (x.outro && (all || !(sh.outro || '').trim())) sh.outro = x.outro;
      sh.edited = true; n++;
    }
    await X.save();
    renderShorts();
    if (X.refreshUsage) X.refreshUsage();
    if (!n) alert('Nothing came back. Try again in a moment.');
  } catch (e) { alert('Writing the narration failed: ' + e.message); }
  finally { b.disabled = false; b.textContent = 'Write narration scripts'; }
}

const parseTime = v => { const p = String(v).trim().split(':').map(Number); return p.some(isNaN) ? null : p.reduce((a, b) => a * 60 + b, 0); };

// the Short and the list (startMedia / endMedia) a photo/video strip belongs to
function stripOf(el) {
  const box = el.closest('[data-scope]');
  if (!box) return null;
  const [id, field] = box.dataset.scope.split('|');
  const sh = shorts(X.cur()).find(x => x.id === id);
  if (!sh) return null;
  // a clip's own list: "clip:<id>" replaces its picture, "setup:<id>" the footage under the narration before it
  const m = /^(clip|setup):(.+)$/.exec(field);
  if (m) {
    const k = sh.clips.find(x => x.id === m[2]);
    if (!k) return null;
    const key = m[1] === 'clip' ? 'media' : 'setupMedia';
    k[key] = k[key] || [];
    return { sh, items: k[key], box };
  }
  sh[field] = sh[field] || [];
  return { sh, items: sh[field], box };
}

// Adding photos or videos. The file inputs get this handler directly (not through the list), so a
// file still arrives if the list was redrawn while the file picker was open.
async function onMedia(e) {
  if (e.target.dataset.busy) return;
  e.target.dataset.busy = '1';
  try {
    const st = stripOf(e.target);
      if (!st) return;
      const c = X.cur();
      const statusEl = st.box.querySelector('[data-status]');
      const onStatus = t => { if (statusEl) statusEl.textContent = t; };
      if (e.target.matches('[data-media-replace]')) {
        const files = [...e.target.files]; e.target.value = '';
        const k = st.items.findIndex(x => x.id === e.target.dataset.mediaReplace);
        if (!files.length || k < 0) return;
        onStatus('Adding…');
        const { items, skipped } = await addFiles(c.id, files, onStatus);
        if (items[0]) st.items[k] = items[0];
        if (skipped.length) alert(`This could not be used: ${skipped.join(', ')}`);
      } else if (e.target.matches('[data-media-add]')) {
        const files = [...e.target.files]; e.target.value = '';
        onStatus('Adding…');
        const { items, skipped } = await addFiles(c.id, files, onStatus);
        st.items.push(...items);
        if (skipped.length) alert(`These were skipped (photos: JPG, PNG, WEBP; videos: MP4, MOV): ${skipped.join(', ')}`);
      } else {
        const f = X.fileById(e.target.value); e.target.value = '';
        if (f) st.items.push(casePhotoItem(f));
      }
      st.sh.edited = true;
      await X.save();
      renderShorts();

  } catch (err) {
    alert('Adding it failed: ' + err.message);
  } finally {
    delete e.target.dataset.busy;
  }
}

function wire() {
  $('shortsIntros').addEventListener('click', writeIntros);
  $('shortsTikTok').addEventListener('click', makeTikTok);
  $('shortsList').addEventListener('change', async e => {
    if (e.target.closest('[data-tl]')) {
      const f = X.fileById(e.target.closest('[data-lines-for]').dataset.linesFor);
      if (f && await applyLineEdit(e, f)) renderShorts();
      return;
    }
    if (e.target.matches('[data-case-photo]')) return onMedia(e);
  }, true);
  $('shortsList').addEventListener('click', async e => {
    if (e.target.closest('[data-tl="split"], [data-tl="del"], [data-tl="priv"], [data-tl="unpriv"], [data-tl="translate"], [data-tl="untr"]')) {
      const f = X.fileById(e.target.closest('[data-lines-for]').dataset.linesFor);
      if (f && await applyLineEdit(e, f)) renderShorts();
      return;
    }
    const mb = e.target.closest('[data-media]');
    if (!mb) return;
    e.stopPropagation();
    const st = stripOf(mb);
    if (!st) return;
    const k = st.items.findIndex(x => x.id === mb.dataset.item);
    if (k < 0) return;
    if (mb.dataset.media === 'trim') return openTrim(st.items[k], 0, async () => { await X.save(); renderShorts(); });
    if (mb.dataset.media === 'del') st.items.splice(k, 1);
    else if (mb.dataset.media === 'left' && k > 0) [st.items[k - 1], st.items[k]] = [st.items[k], st.items[k - 1]];
    else if (mb.dataset.media === 'right' && k < st.items.length - 1) [st.items[k + 1], st.items[k]] = [st.items[k], st.items[k + 1]];
    st.sh.edited = true;
    await X.save();
    renderShorts();
  }, true);
  $('shortsFind').addEventListener('click', async () => {
    const c = X.cur();
    if (!c) return;
    const kept = shorts(c).filter(sh => sh.edited || isTT(sh));
    if (shorts(c).length > kept.length && !confirm(`Replace the suggested Shorts you haven't changed yet? (The ones you edited and your TikToks stay.)`)) return;
    $('shortsFind').disabled = true; $('shortsNote').textContent = 'Looking through the moments…';
    try {
      const found = await findMoments(c, +$('shortsCount').value);
      const fresh = found.filter(n => !kept.some(k => k.clips.some(a => n.clips.some(b => a.file === b.file && a.start < b.end && a.end > b.start))));
      c.shorts = kept.concat(fresh);
      await X.save();
      renderShorts();
      if (!found.length) alert('No moments were found. Analyze the case videos first (Files tab).');
    } finally { $('shortsFind').disabled = false; }
  });
  const list = $('shortsList');
  const at = e => {
    const li = e.target.closest('[data-sh]');
    const sh = li && shorts(X.cur()).find(x => x.id === li.dataset.sh);
    const row = e.target.closest('[data-k]');
    return { sh, k: sh && row ? sh.clips[+row.dataset.k] : null };
  };
  list.addEventListener('input', e => {
    const { sh, k } = at(e);
    if (sh && k && e.target.dataset.skt) {
      k.setup = e.target.value; sh.edited = true;
      clearTimeout(list._t); list._t = setTimeout(() => X.save(), 600);
      e.target.closest('.short-card').querySelector('.short-len').textContent = X.fmtH(lengthOf(sh));
      return;
    }
    const f = e.target.dataset.sf;
    if (!sh || !f) return;
    sh[f] = e.target.value; sh.edited = true;
    clearTimeout(list._t); list._t = setTimeout(() => X.save(), 600);
    if (f === 'intro' || f === 'outro') { const b = e.target.closest('.short-card').querySelector('.short-len'); const len = lengthOf(sh); b.textContent = X.fmtH(len); }
  });
  list.addEventListener('change', async e => {
    const { sh, k } = at(e);
    const key = e.target.dataset.sk;
    if (!sh || !k || !key) return;
    const t = parseTime(e.target.value);
    if (t == null) return renderShorts();
    k[key] = t;
    if (k.end <= k.start + 1) k.end = k.start + 1;
    sh.edited = true;
    await X.save(); renderShorts();
  });
  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-sa]');
    if (!b) return;
    const c = X.cur();
    const { sh, k } = at(e);
    if (!sh) return;
    const act = b.dataset.sa;
    if (act === 'open') return X.openShort(sh);
    if (act === 'nfaces') {
      const u = (X.shortFootage(sh) || {})[b.dataset.part];
      if (u && u.f) X.openFaces(u.f, u.a, Math.max(u.a + 1, u.b));
      return;
    }
    if (act === 'copy') {
      const text = scriptParts(sh).join('\n\n');
      const was = b.textContent;
      try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; setTimeout(() => { b.textContent = was; }, 1500); } catch (e) { alert(text); }
      return;
    }
    if (act === 'delete') {
      if (!confirm(`Delete "${sh.title}"?`)) return;
      c.shorts = shorts(c).filter(x => x !== sh);
    } else if (act === 'nudge' && k) {
      const f = X.fileById(k.file);
      const d = +b.dataset.d;
      if (b.dataset.edge === 'start') k.start = Math.max(0, Math.min(k.end - 1, k.start + d));
      else k.end = Math.max(k.start + 1, Math.min((f && f.duration) || Infinity, k.end + d));
    } else if (act === 'sentence' && k) {
      const f = X.fileById(k.file);
      if (!f) return;
      const n = await wholeSentences(f, k.start, k.end);
      if (n.start === k.start && n.end === k.end) return alert('This clip already starts and ends on a whole sentence.');
      k.start = n.start; k.end = n.end;
    } else if (act === 'faces' && k) {
      const f = X.fileById(k.file);
      if (f) X.openFaces(f, k.start, k.end);
      return;
    } else if (act === 'lines' && k) {
      if (editLines.has(k.id)) editLines.delete(k.id); else editLines.add(k.id);
      return renderShorts();
    } else if (act === 'delclip' && k) {
      sh.clips = sh.clips.filter(x => x !== k);
    } else return;
    sh.edited = true;
    await X.save();
    renderShorts();
  });
}
