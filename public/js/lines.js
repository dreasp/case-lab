// Fixing who said what and the words of transcript lines. Used on the Story tab (per clip) and in
// the final preview (the lines around a caption). Edits go into the file's transcript, so every
// caption, clip and the file viewer use them.

import { getWords, splitTime, timeLine } from './words.js';

let X = null;
export function initLines(helpers) { X = helpers; }

const utts = f => (f && f.transcript && f.transcript.utterances) || [];

// Private information (a phone number, an address) silenced in the audio and hidden in the
// captions: stored on the file as stretches of its own time, so every clip that uses it is covered
export const privateIn = (f, a, b) => ((f && f.privacy) || []).filter(r => r.e > a && r.s < b);

// Lines that may need English captions: the file was transcribed as another language, or the line
// is full of common Spanish words
const ES = new Set('que de la el en y a los se no por con una su para es lo como más pero sus le ya o este sí porque esta entre cuando muy sin sobre también me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto mí antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo nosotros mi mis tú te ti tu tus ellas nosotras vosotros os mío mía tuyo suyo nuestro usted ustedes señor señora mamá hijo hija bebé usted anoche vio gracias dónde cómo cuándo estaba estoy está están fue era tengo tiene hace sabe dijo bueno okay'.split(' '));
export function looksForeign(f, text) {
  const lang = f && f.transcript && f.transcript.language;
  if (lang && !/^en/i.test(lang)) return true;
  const w = String(text || '').toLowerCase().replace(/[^a-záéíóúñü\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (w.length < 3) return false;
  const hits = w.filter(x => ES.has(x)).length;
  return hits / w.length > 0.3 && (/[¿¡]/.test(text) || w.some(x => /[áéíóúñ]/.test(x) || ['que', 'el', 'los', 'por', 'con', 'una', 'pero', 'muy', 'está', 'estaba', 'usted', 'hija', 'hijo', 'anoche', 'gracias'].includes(x)));
}

async function translateLines(f, el) {
  const utt = utts(f);
  const idx = String(el.dataset.us || '').split(',').map(Number).filter(i => utt[i]);
  if (!idx.length) return false;
  const names = X.speakerMap(f);
  const c = X.cur();
  const old = el.textContent;
  el.disabled = true; el.textContent = 'Translating…';
  try {
    const r = await X.api('case/translate', { title: c.title, context: X.contextText(c), lines: idx.map(i => ({ i, who: names[utt[i].sp] || 'Speaker ' + utt[i].sp, text: utt[i].text })) });
    if (!r.translations.length) { alert('All of these lines are already in English.'); return false; }
    for (const t of r.translations) if (utt[t.i]) { utt[t.i].tr = t.en; utt[t.i].trLang = t.lang; }
    if (X.refreshUsage) X.refreshUsage();
  } catch (err) { alert('The translation failed: ' + err.message); return false; }
  finally { el.disabled = false; el.textContent = old; }
  f.transcriptEdited = true;
  await X.save();
  return true;
}

// Lines of a file overlapping a stretch of time (seconds in the file), with their index
export const linesBetween = (f, a, b) => utts(f).map((u, i) => ({ u, i })).filter(x => x.u.e > a && x.u.s < b);

export function linesHtml(f, rows, focusAt = null) {
  const names = X.speakerMap(f);
  const letters = [...new Set([...utts(f).map(u => u.sp), ...Object.keys(f.speakerNames || {})])];
  const opts = sp => letters.map(l => `<option value="${X.esc(l)}" ${l === sp ? 'selected' : ''}>${X.esc(names[l] || 'Speaker ' + l)}</option>`).join('') + '<option value="__new">+ Someone else…</option><option value="__rename">✎ Rename this speaker…</option>';
  if (!rows.length) return '<span class="muted">No speech here.</span>';
  const foreign = rows.some(({ u }) => looksForeign(f, u.text) && !u.tr);
  return `<div class="tl-help muted small-text">Fix who is speaking and what they say. To give part of a line to someone else: click in the text where they start talking, click "Split here", then pick the speaker for the new line. Changes apply to this file everywhere (captions, transcript).</div>
    <div class="tl-trbar"><button class="btn ${foreign ? '' : 'ghost'} small" data-tl="translate" data-us="${rows.map(r => r.i).join(',')}" type="button" title="Lines in Spanish or another language get English captions (Gemini, well under 1 cent)">Translate other languages to English</button>${foreign ? ' <span class="small-text tl-foreign">Some lines here look like they are not in English.</span>' : ''}</div>` +
    rows.map(({ u, i }) => `<div class="tl-line ${focusAt != null && u.s <= focusAt && u.e >= focusAt ? 'tl-focus' : ''}" data-u="${i}">
      <span class="mono small-text muted">${X.fmtH(u.s)}</span>
      <select data-tl="sp">${opts(u.sp)}</select>
      <textarea data-tl="text" rows="${Math.min(5, Math.max(1, Math.ceil(u.text.length / 90)))}">${X.esc(u.text)}</textarea>
      <div class="tl-btns"><button class="btn ghost small" data-tl="split" type="button" title="Split this line where the text cursor is">Split here</button><button class="btn ghost small" data-tl="priv" type="button" title="Highlight words in this line first (a phone number, an address): they are silenced in the video and hidden in the captions">Silence selected</button><button class="btn ghost small" data-tl="del" type="button" title="Delete this line">✕</button></div>
      ${u.tr != null ? `<div class="tl-tr"><span class="small-text muted">English captions${u.trLang ? ' (translated from ' + X.esc(u.trLang) + ')' : ''}:</span><textarea data-tl="tr" rows="${Math.min(4, Math.max(1, Math.ceil(u.tr.length / 90)))}">${X.esc(u.tr)}</textarea><button class="btn ghost small" data-tl="untr" type="button" title="Show the original words in the captions again">Remove</button></div>` : ''}
      ${privateIn(f, u.s, u.e).map(r => `<div class="tl-priv small-text"><span>🔇 Silenced and hidden: "${X.esc(r.text)}" <span class="mono muted">${X.fmtH(r.s)}</span></span> <button class="btn ghost small" data-tl="unpriv" data-k="${(f.privacy || []).indexOf(r)}" type="button">Undo</button></div>`).join('')}
    </div>`).join('');
}

// Handles a change or click inside the line editor. Returns true when the transcript changed.
export async function applyLineEdit(e, f) {
  const el = e.target.closest('[data-tl]');
  const utt = utts(f);
  if (el && e.type === 'click' && el.dataset.tl === 'translate') return translateLines(f, el);
  const row = el && el.closest('.tl-line');
  if (!el || !row || !utt.length) return false;
  const i = +row.dataset.u, u = utt[i];
  if (!u) return false;
  const act = el.dataset.tl;
  if (e.type === 'change' && act === 'sp') {
    if (el.value === '__rename') {
      el.value = u.sp;
      const now = X.speakerMap(f)[u.sp] || 'Speaker ' + u.sp;
      const name = (prompt(`New name for "${now}"?\n\nIt changes everywhere: every line, every file of this case where "${now}" appears, and the captions. (For example "Irina" instead of "Irina Garcia".)`, now) || '').trim();
      if (!name || name === now) return false;
      X.renameSpeaker(f, u.sp, name);
      await X.save();
      return true;
    }
    if (el.value === '__new') {
      const name = (prompt('Who is speaking? (for example "911 Operator" or "Witness 3")') || '').trim();
      if (!name) { el.value = u.sp; return false; }
      const names = X.speakerMap(f);
      let letter = Object.keys(names).find(k => names[k].toLowerCase() === name.toLowerCase());
      if (!letter) { let k = 1; while (names['N' + k] || utt.some(x => x.sp === 'N' + k)) k++; letter = 'N' + k; f.speakerNames = { ...(f.speakerNames || {}), [letter]: name }; }
      u.sp = letter;
    } else u.sp = el.value;
  } else if (e.type === 'change' && act === 'text') {
    u.text = el.value.trim();
    if (!u.text) utt.splice(i, 1);
  } else if (e.type === 'click' && act === 'split') {
    const ta = row.querySelector('textarea');
    const pos = ta.selectionStart;
    const a = ta.value.slice(0, pos).trim(), b = ta.value.slice(pos).trim();
    if (!a || !b) { alert('First click in the text exactly where the other person starts talking, then click "Split here".'); return false; }
    const wa = a.split(/\s+/).length, wb = b.split(/\s+/).length;
    // exact time the other person starts talking (from the word timing), or an estimate
    const exact = splitTime(u, a, b, await getWords(X.cur(), f), utt.slice(Math.max(0, i - 3), i), utt.slice(i + 1, i + 4));
    const t = exact != null && exact > u.s && exact < u.e ? exact : u.s + (u.e - u.s) * wa / (wa + wb);
    utt.splice(i + 1, 0, { ...u, s: Math.round(t * 100) / 100, text: b });
    u.e = Math.round(t * 100) / 100; u.text = a;
  } else if (e.type === 'click' && act === 'priv') {
    const ta = row.querySelector('textarea');
    const a = ta.selectionStart, b = ta.selectionEnd;
    if (!(b > a) || !ta.value.slice(a, b).trim()) { alert('First highlight the words to keep private in this line (drag over them with the mouse), then click "Silence selected".'); return false; }
    if (ta.value.trim() !== u.text) u.text = ta.value.trim();
    // the words the highlight touches, and their exact times
    const tokens = [...ta.value.matchAll(/\S+/g)].map(m => ({ a: m.index, b: m.index + m[0].length }));
    const picked = tokens.map((t, k) => ({ ...t, k })).filter(t => t.b > a && t.a < b);
    const timed = timeLine({ ...u, text: ta.value.trim() }, await getWords(X.cur(), f));
    const first = timed[picked[0].k], last = timed[picked[picked.length - 1].k];
    let s0, e0;
    if (first && last && last.e > first.s) { s0 = first.s; e0 = last.e; }
    else { const len = (u.e - u.s) / Math.max(1, tokens.length); s0 = u.s + len * picked[0].k; e0 = u.s + len * (picked[picked.length - 1].k + 1); }
    // a little extra on both sides so no syllable slips through
    f.privacy = [...(f.privacy || []), { s: Math.max(0, +(s0 - 0.12).toFixed(2)), e: +(e0 + 0.12).toFixed(2), text: ta.value.slice(picked[0].a, picked[picked.length - 1].b) }];
  } else if (e.type === 'change' && act === 'tr') {
    u.tr = el.value.trim();
    if (!u.tr) { delete u.tr; delete u.trLang; }
  } else if (e.type === 'click' && act === 'untr') {
    delete u.tr; delete u.trLang;
  } else if (e.type === 'click' && act === 'unpriv') {
    (f.privacy || []).splice(+el.dataset.k, 1);
  } else if (e.type === 'click' && act === 'del') {
    if (!confirm('Delete this line from the transcript?')) return false;
    utt.splice(i, 1);
  } else return false;
  f.transcriptEdited = true;
  await X.save();
  return true;
}
