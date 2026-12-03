// Footage analysis: speaker-labeled transcripts (AssemblyAI), what happens on screen (Gemini
// watching the small analysis copy), photo descriptions, and the master case timeline.
// The original footage stays on your computer; only small analysis copies are in storage.

const express = require('express');
const cloud = require('./cloud');
const usage = require('./usage');
const { generateJSON } = require('./gemini');

const router = express.Router();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- AssemblyAI: who said what ----------
const AAI = () => (process.env.ASSEMBLYAI_BASE || 'https://api.assemblyai.com').replace(/\/$/, '');
const AAI_KEY = () => String(process.env.ASSEMBLYAI_API_KEY || '').trim();
const AAI_PRICE = { base: 0.21, speakers: 0.02, keyterms: 0.05 }; // US dollars per hour (October 2026)
const counted = new Set();

async function aai(path, opts = {}) {
  const r = await fetch(AAI() + path, { ...opts, headers: { authorization: AAI_KEY(), ...(opts.headers || {}) } });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!r.ok) throw new Error(`AssemblyAI error ${r.status}: ${(data.error || text).slice(0, 200)}`);
  return data;
}

// Names and special words from the case context, so they're heard correctly
function keyterms(list) {
  const seen = new Set();
  return (list || []).map(t => String(t).trim()).filter(t => t && t.split(/\s+/).length <= 6 && t.length <= 60)
    .filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 200);
}

router.post('/case/transcribe', async (req, res) => {
  try {
    if (!AAI_KEY()) return res.status(400).json({ error: 'ASSEMBLYAI_API_KEY is not set on the server.' });
    const { key, terms } = req.body || {};
    if (!cloud.KEY_RE.test(String(key || ''))) return res.status(400).json({ error: 'Bad key' });
    const kt = keyterms(terms);
    const body = {
      audio_url: await cloud.signedUrl(key, 'GET', {}, 6 * 3600),
      speech_models: ['universal-3-5-pro'],
      speaker_labels: true,
      language_detection: true,
      punctuate: true,
      format_text: true,
    };
    if (kt.length) body.keyterms_prompt = kt;
    const t = await aai('/v2/transcript', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    res.json({ id: t.id, keyterms: kt.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/case/transcribe/:id', async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^\w-]/g, '');
    const t = await aai('/v2/transcript/' + id);
    if (t.status === 'error') return res.json({ status: 'error', error: t.error || 'Transcription failed' });
    if (t.status !== 'completed') return res.json({ status: t.status });
    if (!counted.has(id) && t.audio_duration) {
      counted.add(id);
      const perHour = AAI_PRICE.base + AAI_PRICE.speakers + (Number(req.query.kt) > 0 ? AAI_PRICE.keyterms : 0);
      usage.addCost(t.audio_duration / 3600 * perHour).catch(() => {});
    }
    const utterances = (t.utterances || []).map(u => ({ sp: u.speaker, s: u.start / 1000, e: u.end / 1000, text: u.text }));
    res.json({ status: 'completed', duration: t.audio_duration, language: t.language_code || null, utterances });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Exact timing of every word of a finished transcript (for captions that match the speech).
// Reading a finished transcript again is free at AssemblyAI.
router.get('/case/words/:id', async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^\w-]/g, '');
    const t = await aai('/v2/transcript/' + id);
    if (t.status !== 'completed') return res.status(400).json({ error: 'This transcript is not available.' });
    const r2 = x => Math.round(x / 10) / 100;
    res.json({ words: (t.words || []).map(w => [r2(w.start), r2(w.end), w.text]) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Gemini: send the analysis copy so the AI can watch it ----------
const G_BASE = () => (process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
const G_KEY = () => String(process.env.GEMINI_API_KEY || '').trim();

// Copies the analysis copy from cloud storage to Gemini. A dropped connection ("fetch failed") is
// tried again twice, since big videos take a while to send.
router.post('/case/gemini-upload', async (req, res) => {
  const { key } = req.body || {};
  if (!cloud.KEY_RE.test(String(key || ''))) return res.status(400).json({ error: 'Bad key' });
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return res.json(await sendToGemini(req.body)); } catch (e) {
      last = e;
      if (!/fetch failed|socket|ECONNRESET|terminated/i.test(e.message + ' ' + ((e.cause && e.cause.code) || ''))) break;
      console.warn('Gemini upload dropped, trying again:', e.cause ? e.cause.code || e.cause.message : e.message);
      await new Promise(r => setTimeout(r, 10000 * (attempt + 1)));
    }
  }
  const why = last.cause ? ` (${last.cause.code || last.cause.message})` : '';
  res.status(500).json({ error: /fetch failed/.test(last.message) ? `Sending the video to Gemini kept failing${why}. Your progress is saved: press "Analyze all" again in a few minutes.` : last.message });
});

async function sendToGemini({ key, name, mime }) {
  {
    const src = await fetch(await cloud.signedUrl(key, 'GET'));
    if (!src.ok) throw new Error('Could not read the analysis copy from storage (' + src.status + ')');
    const size = Number(src.headers.get('content-length'));
    const type = /^(video\/mp4|application\/pdf)$/.test(String(mime)) ? mime : (src.headers.get('content-type') || 'video/mp4');
    const start = await fetch(`${G_BASE()}/upload/v1beta/files`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': G_KEY(),
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(size),
        'X-Goog-Upload-Header-Content-Type': type,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: String(name || key).slice(0, 120) } }),
    });
    const uploadUrl = start.headers.get('x-goog-upload-url');
    if (!start.ok || !uploadUrl) throw new Error('Gemini did not accept the upload: ' + (await start.text()).slice(0, 200));
    const up = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Length': String(size), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
      body: src.body,
      duplex: 'half',
    });
    const data = await up.json().catch(() => ({}));
    if (!up.ok || !data.file) throw new Error('Upload to Gemini failed: ' + JSON.stringify(data).slice(0, 200));
    return { name: data.file.name, uri: data.file.uri, state: data.file.state, mime: data.file.mimeType || type };
  }
}

router.get('/case/gemini-file/:id', async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^\w-]/g, '');
    const r = await fetch(`${G_BASE()}/v1beta/files/${id}`, { headers: { 'x-goog-api-key': G_KEY() } });
    const data = await r.json().catch(() => ({}));
    if (r.status === 404 || r.status === 403) return res.json({ state: 'GONE' });
    // Google sometimes can't describe a file it received (a 500 error every time for that file).
    // The app then sends the video again instead of stopping.
    if (r.status >= 500) return res.json({ state: 'BROKEN', error: 'Gemini file check failed: ' + JSON.stringify(data).slice(0, 200) });
    if (!r.ok) throw new Error('Gemini file check failed: ' + JSON.stringify(data).slice(0, 200));
    res.json({ state: data.state, uri: data.uri, error: data.error && data.error.message });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- the instructions ----------
const STYLE = `You are a meticulous research assistant for a true crime YouTube channel that tells real cases with respect.
- Be factual and neutral. Describe only what is actually seen or heard. Never invent names, motives or events.
- Respect victims: refer to them with dignity, never sensationalize injuries or suffering.
- When something is unclear (a name, a word, who is speaking), say so in "uncertain" instead of guessing.
- Use the CASE CONTEXT to identify people and spell names exactly as written there.`;

const fmtT = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };

// Transcript lines labeled with times counted from zero (the start of the part being watched)
function transcriptText(utt, from, to, zero = 0) {
  return (utt || []).filter(u => u.e >= from && u.s <= to)
    .map(u => `[${fmtT(Math.max(0, u.s - zero))}] Speaker ${u.sp}: ${u.text}`).join('\n').slice(0, 120000);
}

// "1:02:03", "4:05" or 245 -> seconds. The AI is asked for clock-style strings because it
// converts long times to seconds badly.
function parseTime(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (m) return (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3];
  const n = parseFloat(v);
  return isFinite(n) ? n : null;
}

// Turns the AI's part-relative times into seconds from the start of the file
function fixTimes(out, from, len) {
  if (!out || typeof out !== 'object') return out;
  const abs = v => {
    let t = parseTime(v);
    if (t == null) return from;
    // a time already counted from the start of the file
    if (from > 0 && t > len + 30 && t >= from - 30 && t <= from + len + 30) t -= from;
    return from + Math.min(Math.max(0, t), len);
  };
  for (const e of out.events || []) e.t = abs(e.t);
  for (const k of ['moments', 'sensitive']) for (const m of out[k] || []) {
    m.start = abs(m.start);
    m.end = Math.max(m.start, abs(m.end));
  }
  return out;
}

// One part of a video (long videos are analyzed in 40-minute parts)
router.post('/case/analyze-video', async (req, res) => {
  try {
    const { uri, mime, fileName, duration, context, utterances, from = 0, to, title } = req.body || {};
    const end = Math.min(Number(to) || duration, duration);
    const len = Math.max(1, end - from);
    const transcript = transcriptText(utterances, from, end, from);
    const prompt = `${STYLE}

CASE: ${title || ''}
CASE CONTEXT (names, roles, known facts, written by the researcher):
"""${String(context || '').slice(0, 24000)}"""

FILE: ${fileName} (${fmtT(duration)} long). You are watching one part of it: ${fmtT(len)} long.
TIMES: count every time from the start of THIS PART, which is 0:00 and ends at ${fmtT(len)}. The transcript below uses the same times. Write every time as a string like "4:05" (minutes:seconds), never as a number of seconds.
The video is shown at 1 frame per second without sound. Here is the speaker-labeled transcript of this part (speaker letters come from voice separation and may need names):
"""
${transcript || '(no speech in this part)'}
"""

Return JSON:
{
  "clock_start": on-screen date and time printed on the footage (bodycam/dashcam overlay) at 0:00 of this part, written exactly like "2023-03-14 21:04:12", or null if none is visible,
  "camera": who is wearing or holding the camera, or what kind of camera it is (e.g. "Officer Diaz bodycam", "patrol car dashcam", "interview room camera"),
  "speakers": { "A": "name or role of speaker A", ... } for every speaker letter in the transcript (use case context names when clearly identifiable, otherwise roles like "Officer (camera wearer)", "Woman in red jacket"),
  "summary": 3 to 6 sentences about what happens in this part,
  "events": [ { "t": "m:ss", "what": one sentence } ] for every notable change in what is seen or said, about one every 15 to 60 seconds,
  "moments": [ { "start": "m:ss", "end": "m:ss", "title": short title, "description": 1-2 sentences, "importance": 1 to 5 (5 = essential to the story), "kind": "dialogue" | "action" | "reveal" | "emotional" | "context", "quote": the key line said, copied from the transcript, or "" } ] for the moments worth showing in a video (usually 10 to 40 seconds each),
  "people": [ { "who": name or role, "description": what they look like / do } ],
  "visible_text": [ important text seen on screen (signs, documents, plates, addresses) ],
  "sensitive": [ { "start": "m:ss", "end": "m:ss", "note": what is graphic or private (injuries, bodies, minors, nudity, personal info) } ],
  "uncertain": [ things a researcher should double-check ]
}`;
    const parts = [
      { file_data: { file_uri: uri, mime_type: mime || 'video/mp4' }, video_metadata: { start_offset: `${Math.floor(from)}s`, end_offset: `${Math.ceil(end)}s` } },
      { text: prompt },
    ];
    const out = await generateJSON(parts, { temperature: 0.2, images: true });
    // a cut-off answer can end with a half-written item: drop those
    fixTimes(out, Number(from) || 0, len);
    if (out && Array.isArray(out.moments)) out.moments = out.moments.filter(m => m && m.title && m.start != null && m.end != null);
    if (out && Array.isArray(out.events)) out.events = out.events.filter(e => e && (e.what || e.description || e.text));
    res.json({ result: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Audio-only files (911 calls, phone recordings): analysis from the transcript
router.post('/case/analyze-audio', async (req, res) => {
  try {
    const { fileName, duration, context, utterances, title } = req.body || {};
    const prompt = `${STYLE}

CASE: ${title || ''}
CASE CONTEXT:
"""${String(context || '').slice(0, 24000)}"""

FILE: ${fileName} (audio only, ${fmtT(duration)} long). Write every time as a string like "4:05" (minutes:seconds), copied from the transcript labels, never as a number of seconds.
Speaker-labeled transcript:
"""
${transcriptText(utterances, 0, duration + 1) || '(no speech)'}
"""

Return JSON:
{ "clock_start": date/time of the recording if it is said or known, else null,
  "camera": "audio recording" plus what kind (e.g. "911 call", "jail phone call"),
  "speakers": { "A": "name or role", ... },
  "summary": 3 to 6 sentences,
  "events": [ { "t": "m:ss", "what": one sentence } ],
  "moments": [ { "start": "m:ss", "end": "m:ss", "title", "description", "importance": 1-5, "kind", "quote" } ],
  "people": [ { "who", "description" } ], "visible_text": [], "sensitive": [ { "start": "m:ss", "end": "m:ss", "note" } ], "uncertain": [] }`;
    res.json({ result: fixTimes(await generateJSON([{ text: prompt }], { temperature: 0.2 }), 0, Math.max(1, Number(duration) || 1)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PDF documents (police reports, warrants, autopsy reports...): Gemini reads every page, scans too
router.post('/case/analyze-document', async (req, res) => {
  try {
    const { uri, fileName, context, title } = req.body || {};
    const prompt = `${STYLE}

CASE: ${title || ''}
CASE CONTEXT:
"""${String(context || '').slice(0, 24000)}"""

DOCUMENT: ${fileName}. Read every page (including scanned or handwritten pages). Return JSON:
{
  "doc_type": what kind of document it is (e.g. "Police incident report", "Search warrant", "Autopsy report", "Witness statement", "Court ruling"),
  "date": the main date of the document as written, or null,
  "summary": 3 to 6 sentences,
  "key_facts": [ the important facts, one sentence each, with page numbers like "(p. 3)" ],
  "people": [ { "who": name as written, "role": role in the case } ],
  "timeline": [ { "when": date/time as written, "what": one sentence } ] for every dated or timed event in the document,
  "quotes": [ { "who": speaker or writer, "quote": exact words, "page": page number } ] for statements worth quoting,
  "redactions": short note on what is blacked out, or "",
  "sensitive": [ graphic or private details to handle carefully, with page ],
  "uncertain": [ unreadable parts or things to double-check ]
}`;
    const out = await generateJSON([{ file_data: { file_uri: uri, mime_type: 'application/pdf' } }, { text: prompt }], { temperature: 0.2 });
    res.json({ result: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Photos: short descriptions (the AI sees the small analysis copies)
router.post('/case/photos', async (req, res) => {
  try {
    const { context, photos, title } = req.body || {};
    const parts = [{ text: `${STYLE}

CASE: ${title || ''}
CASE CONTEXT:
"""${String(context || '').slice(0, 24000)}"""

Describe each numbered photo from this case file. Return a JSON array, one object per photo:
{ "id": photo id, "description": 1-2 factual sentences, "shows": "scene" | "evidence" | "person" | "document" | "vehicle" | "map" | "other", "people": names from the case context only if clearly identifiable (else []), "text": important readable text or "", "sensitive": true if graphic (injuries, bodies), shows a minor, or personal data, "usefulness": 1-5 for a YouTube video (5 = very useful, 1 = not usable) }` }];
    for (const ph of (photos || []).slice(0, 24)) {
      if (!cloud.KEY_RE.test(String(ph.key || ''))) continue;
      try {
        const r = await fetch(await cloud.signedUrl(ph.key, 'GET'));
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        parts.push({ text: `Photo ${ph.id} (${String(ph.name || '').slice(0, 80)}):` });
        parts.push({ inline_data: { mime_type: 'image/jpeg', data: buf.toString('base64') } });
      } catch (e) { /* skip this photo */ }
    }
    const out = await generateJSON(parts, { temperature: 0.2, images: true });
    res.json({ results: Array.isArray(out) ? out : (out.photos || []) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The whole case: chronological timeline across all files + research document
router.post('/case/master', async (req, res) => {
  try {
    const { title, context, files, photos } = req.body || {};
    const fileText = (files || []).map(f => f.type === 'document' ? `=== FILE ${f.id}: ${f.name} (document: ${f.docType || 'document'}${f.date ? ', dated ' + f.date : ''})
Summary: ${f.summary || ''}
Key facts:
${(f.facts || []).map(x => '- ' + x).join('\n')}
Dated events:
${(f.events || []).map(e => `- ${e.when || '?'}: ${e.what}`).join('\n')}
Quotes: ${(f.quotes || []).map(q => `${q.who}: "${q.quote}" (p. ${q.page || '?'})`).join(' | ')}
Uncertain: ${(f.uncertain || []).join('; ')}` : `=== FILE ${f.id}: ${f.name} (${f.type}, ${fmtT(f.duration || 0)}${f.clock ? ', on-screen clock at start: ' + f.clock : ''}${f.camera ? ', ' + f.camera : ''})
Summary: ${f.summary || ''}
Speakers: ${JSON.stringify(f.speakers || {})}
Key moments:
${(f.moments || []).map(m => `- [${fmtT(m.start)}-${fmtT(m.end)}] (${m.importance}/5) ${m.title}: ${m.description}${m.quote ? ` Quote: "${m.quote}"` : ''}`).join('\n')}
Uncertain: ${(f.uncertain || []).join('; ')}`).join('\n\n').slice(0, 300000);
    const photoText = (photos || []).map(p => `- Photo ${p.id} ${p.name}: ${p.description}`).join('\n').slice(0, 40000);
    const prompt = `${STYLE}

CASE: ${title || ''}
CASE CONTEXT:
"""${String(context || '').slice(0, 24000)}"""

Below is the analysis of every file in this case (videos, audio recordings, documents such as police reports) and the photo descriptions. Documents give dates, names and facts; use them to place the footage in time and to name people correctly. For document files, use "t": 0.
Put everything together into one research document. Order events by when they really happened, using the on-screen clocks, what is said and the case context. When files overlap in time (several officers' bodycams, or two camera angles of the same room), merge them and don't repeat the same event twice.
Times inside a file are written like "1:02:03" or "4:05" (from the start of that file). Copy them in the same style, never as a number of seconds.
In sentences, call files by what they show (e.g. "the interview room video"), never by their file id; file ids only go in the "file" fields.

${fileText}

PHOTOS:
${photoText || '(none)'}

Return JSON:
{
  "overview": one paragraph summary of the whole incident as shown in the files,
  "people": [ { "name": name or role, "role": who they are in the case, "appears_in": [file ids] } ],
  "timeline": [ { "when": real date/time if known from a document or what is said, else "", "file": file id, "t": "h:mm:ss" or "m:ss", "what": one sentence } ] in real chronological order,
  "story_beats": [ { "title": short title, "description": what happens and why it matters, "sources": [ { "file": file id, "start": "m:ss", "end": "m:ss" } ] (the 1 to 4 best clips, not every mention) } ] the 6 to 15 beats a documentary would tell, in story order,
  "key_quotes": [ { "file": file id, "t": "m:ss", "speaker": name or role, "quote": exact words } ],
  "open_questions": [ things the footage doesn't answer or that should be checked ],
  "content_warnings": [ { "file": file id, "t": "m:ss", "note": graphic or sensitive material to handle carefully } ]
}`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.3 });
    res.json({ result: tidyMaster(out, files || []) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Story builder: rough cut in story order with narration drafts ----------
const STORY_STYLE = `NARRATION STYLE (the channel's own standards):
- Victim-centered: remember the victim as a person; never sensational, never gory, never describe a case as "fascinating".
- Factually precise: only say what the files or the case context support. Say "police say", "according to" or "alleged" where something is not proven; only call someone guilty if the case context says they were convicted or pleaded guilty.
- Written to be read aloud: full, flowing sentences, not fragments. Plain, warm, serious tone.
- Never use em dashes. Use commas or full stops instead.
- NARRATION LOOKS FORWARD, NEVER BACK. A narration part plays BEFORE the clip it belongs to and prepares the viewer for it: who they are about to see and hear, where and when it happens, what led up to it, and what to pay attention to. It never summarizes or explains a clip the viewer has just watched, and it never gives away what is said in the coming clip (let the footage deliver it).
  Bad (recaps the clip just shown): "Derek told detectives he had been asleep the whole night."
  Good (sets up the next clip): "At 4:46 that morning, detectives sat down with Derek for the first time. Listen to how he describes the hours before the call." 
- THE NARRATION CARRIES THE STORY. The footage shows what happened on camera; the narration gives the viewer what the camera can't: what led up to this moment, who these people are to each other, what investigators and prosecutors later found, and the facts that answer the viewer's questions (what happened, why, was it planned or sudden, what was going on in the family). Take these facts from the CASE CONTEXT and the research, attribute them ("according to prosecutors", "his defense team said"), and never invent any.
- Spread those facts through the whole video, each one placed right before the clip where it helps most (for example: searches or messages found on a phone before the interview where the suspect is asked about that night; a diagnosis before a relative is asked about his mental health). Do not save them all for the end.
- Where a clip's speech is muted, redacted or missing (the moments or summary say so, or there is little or no speech), the narration before it explains what is known about that part from the case context, because the viewer can't hear it.
- Every narration part has substance: 2 to 6 full sentences with at least one real fact (a time, a name, a detail, a finding). Never write one-line transitions like "Once inside, the situation quickly became clear" or "The detectives then shifted their questions". If there is nothing real to add before a clip, leave its setup empty and let the clips play back to back.
- Use the creator's notes (OUTCOME especially) and the ONLINE RESEARCH in the case context for background: who the victim was, how the case ended (charges, plea or verdict, sentence, dates). Only state facts found there or in the footage, and prefer the creator's notes when they disagree.
- Remember the victim as a person somewhere in the video, using only what the case context says about them.
- Near the end, tell viewers how the case ended, using the outcome from the case context.
- Vary the ending reflection from case to case. The very last narration part ends with exactly: "Until next time, stay safe, stay aware, and stay curious. I'll see you in the next video. Bye!"`;

router.post('/case/story', async (req, res) => {
  try {
    const { title, context, style, targetMin = 30, research, files, psych } = req.body || {};
    const target = Math.max(5, Math.min(120, Number(targetMin) || 30));
    const fileText = (files || []).map(f => `=== FILE ${f.id}: ${f.name} (${f.type}, ${fmtT(f.duration || 0)} long${f.clock ? ', on-screen clock at start ' + f.clock : ''}${f.camera ? ', ' + f.camera : ''})
Speakers: ${Object.entries(f.speakers || {}).map(([k, v]) => k + ' = ' + v).join(', ')}
Summary: ${f.summary || ''}
Moments:
${(f.moments || []).map(m => `- [${fmtT(m.start)} to ${fmtT(m.end)}] (${m.importance || '?'}/5${m.sensitive ? ', SENSITIVE' : ''}) ${m.title}: ${m.description}${m.quote ? ` Quote: "${String(m.quote).slice(0, 300)}"` : ''}`).join('\n')}`).join('\n\n').slice(0, 400000);
    const r = research || {};
    const pSecs = psych ? Math.max(10, Math.min(90, Number(psych.secs) || 30)) : 0;
    const psychText = psych ? `
PSYCHOLOGICAL PERSPECTIVE (the creator turned this on):
- After the case outcome has been told, add ONE separate narration part of about ${pSecs} seconds (about ${Math.round(pSecs * 2.6)} words) that gives a short psychological perspective on what happened, then the closing sign-off part.
- Keep it general and grounded: what psychology and behavioral research describe about this kind of situation (for example coercion, escalation, why people confess or stay silent), tied to behavior visible in this case's footage and context. Say "researchers describe" or "experts note", never invent studies or quotes, and do not diagnose or label any real named person.
- Do not add anything to the video's length: keep the total at the target minutes by making other narration parts slightly shorter.${psych.notes ? `\n- The creator wants this angle: """${String(psych.notes).slice(0, 600)}"""` : ''}
` : '';
    const prompt = `${STYLE}

You are the editor of a long-form true crime YouTube video built mostly from real footage (bodycam, interrogation, 911 calls), with short narration in between, in the style of channels like JCS.

CASE: ${title || ''}
CASE CONTEXT (written by the creator, trust it over the footage analysis):
"""${String(context || '').slice(0, 24000)}"""

${STORY_STYLE}
${style ? `\nEXTRA STYLE NOTES FROM THE CREATOR:\n"""${String(style).slice(0, 3000)}"""\n` : ''}${psychText}
CASE RESEARCH (already put together from all files):
Overview: ${r.overview || ''}
Story beats:
${(r.story_beats || []).map((b, i) => `${i + 1}. ${b.title}: ${b.description}`).join('\n')}
Key quotes:
${(r.key_quotes || []).map(q => `- ${q.speaker}: "${String(q.quote || '').slice(0, 300)}"`).join('\n')}

THE FOOTAGE (every time is from the start of that file):
${fileText}

Build the rough cut.
- Target length: about ${target} minutes in total. About 80% of the time should be footage clips, 20% narration.
- Start with a short cold open: one gripping but not graphic clip (20 to 60 seconds), then a narration part that introduces the case.
- After that, tell the story in the order it happened, following the story beats. Several clips in a row without narration are fine when the footage speaks for itself.
- Clips: usually 20 seconds to 3 minutes. Pick whole exchanges: start a little before the first line and end after the last line, so nobody is cut off mid-sentence. Use the moment times above; you may widen a clip to include the lines around a moment.
- Skip waiting, silence, repeats and small talk. Leave out anything marked SENSITIVE unless the story truly needs it, and never anything showing a child's body or injuries.
- Narration parts: 2 to 6 sentences each (about 15 to 45 seconds read aloud). The first one can be longer (up to about 90 seconds). About 20 to 30 narration parts for a 30-minute video is plenty: fewer parts with real substance beat many empty ones.
- Before writing, list in "facts" every important fact in the CASE CONTEXT that the footage doesn't show (background, motive, warning signs, evidence found later, what relatives said), and for each one the clip it will be told before. Then make sure each of them is actually told in that setup.
- Put the narration that introduces a clip in that clip's "setup" field: it is recorded and played right BEFORE that clip. Most clips after the cold open get a setup; clips that simply continue the same scene can leave it empty.
- Use a separate { "type": "narration" } part only where no clip follows it directly: the case outcome near the end, the psychological perspective if asked for, and the closing sign-off.
- Write every time as a string like "1:02:03" or "4:05", copied in the same style as above. Never as a number of seconds.

Return JSON:
{
  "facts": [ { "fact": a fact from the case context, "before": the label of the clip it is told before } ],
  "title_ideas": [ 3 YouTube title ideas, factual and respectful ],
  "segments": [
    { "type": "clip", "file": file id, "start": "h:mm:ss", "end": "h:mm:ss", "label": short label for the editor, "why": one sentence on why this clip is here, "setup": the narration recorded right before this clip, setting it up (or "" for none) },
    { "type": "narration", "text": narration with no clip right after it (outcome, perspective, sign-off) }
  ],
  "notes": [ things the creator should check or decide before recording ]
}`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.5 });
    const byId = Object.fromEntries((files || []).map(f => [String(f.id), f]));
    const segments = [];
    for (const sgm of (out && out.segments) || []) {
      if (!sgm) continue;
      if (sgm.type === 'narration' && String(sgm.text || '').trim()) { segments.push({ type: 'narration', text: String(sgm.text).replace(/\s*[—–]\s*/g, ', ').trim() }); continue; }
      const f = byId[sgm.file];
      if (sgm.type !== 'clip' || !f) continue;
      let start = parseTime(sgm.start), end = parseTime(sgm.end);
      if (start == null || end == null) continue;
      const dur = f.duration || end;
      start = Math.max(0, Math.min(start, dur)); end = Math.max(0, Math.min(end, dur));
      if (end - start < 3) continue;
      // the setup is recorded right before its clip
      const setup = String(sgm.setup || '').replace(/\s*[—–]\s*/g, ', ').trim();
      if (setup) segments.push({ type: 'narration', text: setup });
      segments.push({ type: 'clip', file: f.id, start, end, label: String(sgm.label || ''), why: String(sgm.why || '') });
    }
    res.json({ result: { title_ideas: (out && out.title_ideas) || [], notes: (out && out.notes) || [], segments } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Story: rewrite one narration part so it sets up the clip that follows ----------
router.post('/case/narr-setup', async (req, res) => {
  try {
    const { title, context, text, before, after, told } = req.body || {};
    if (!after) return res.status(400).json({ error: 'There is no clip after this narration part.' });
    const clipText = c => c ? `${c.label || ''} (from "${c.file || ''}", ${fmtT(c.start || 0)} to ${fmtT(c.end || 0)})
What is said in it:
${String(c.lines || '(no speech)').slice(0, 4000)}` : '(none)';
    const prompt = `${STYLE}

You edit the narration of a long-form true crime YouTube video built from real footage, for the channel "Crime and Psyche".

CASE: ${title || ''}
CASE CONTEXT (written by the creator, trust it):
"""${String(context || '').slice(0, 16000)}"""

${STORY_STYLE}

THE CLIP THE VIEWER HAS JUST WATCHED (for continuity only; do not summarize it):
${clipText(before)}

THE CLIP THAT PLAYS RIGHT AFTER THIS NARRATION:
${clipText(after)}

THE REST OF THE NARRATION, ALREADY IN THE VIDEO (do not repeat facts told here):
"""${String(told || '').slice(0, 12000)}"""

THE CREATOR'S CURRENT NARRATION FOR THIS SPOT:
"""${String(text || '').slice(0, 3000)}"""

Rewrite this narration part so it sets up the clip that plays right after it: who we are about to see and hear, where and when, what led up to it, and what to listen or watch for. Keep the facts, names and dates from the current narration; drop anything that only recaps the clip just watched. Do not give away what is said in the coming clip.
Give it substance: bring in one or two facts from the CASE CONTEXT that the footage doesn't show and that help the viewer understand this moment (background, motive, warning signs, what investigators or prosecutors later found), attributed ("according to prosecutors"), as long as they are not already told elsewhere in the narration. If the coming clip's speech is muted or missing, say what is known about that part from the case context. Never invent facts. 2 to 5 full flowing sentences, no em dashes.

Return JSON: { "text": "the new narration" }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.4 });
    const t = String((out && out.text) || '').replace(/\s*[—–]\s*/g, ', ').trim();
    if (!t) return res.status(500).json({ error: 'Nothing came back. Try again in a moment.' });
    res.json({ text: t });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Captions: English translations of lines spoken in another language ----------
router.post('/case/translate', async (req, res) => {
  try {
    const { title, context, lines } = req.body || {};
    const list = (lines || []).slice(0, 400);
    if (!list.length) return res.status(400).json({ error: 'No lines sent.' });
    const prompt = `You translate the captions of real police footage (bodycam, interviews) for an English-speaking YouTube audience.

CASE: ${title || ''}
CASE CONTEXT (names and places, for correct spelling):
"""${String(context || '').slice(0, 6000)}"""

Below are the transcript lines of one clip, in order (line number, speaker, text). Some lines may be in Spanish or another language, others in English.
For every line that is NOT in English, write a natural English translation for on-screen captions: faithful to what was said, plain spoken English, same meaning and tone, no added explanations. Keep names, addresses and numbers as they are. Leave English lines out.

LINES:
${list.map(l => `${l.i} | ${String(l.who || '').slice(0, 40)} | ${String(l.text || '').slice(0, 1200)}`).join('\n')}

Return JSON: { "translations": [ { "i": line number, "lang": the language it was in (for example "Spanish"), "en": the English translation } ] }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.2 });
    const ids = new Set(list.map(l => String(l.i)));
    const translations = ((out && out.translations) || [])
      .filter(t => t && ids.has(String(t.i)) && String(t.en || '').trim())
      .map(t => ({ i: Number(t.i), lang: String(t.lang || '').slice(0, 30), en: String(t.en).replace(/\s*[—–]\s*/g, ', ').trim() }));
    res.json({ translations });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Shorts: a short intro to record for each Short ----------
router.post('/case/short-intros', async (req, res) => {
  try {
    const { title, context, shorts } = req.body || {};
    const list = (shorts || []).slice(0, 12);
    const prompt = `${STYLE}

You write the spoken narration for vertical YouTube Shorts / TikToks / Reels cut from real police footage of a true crime case. Each Short is: the creator's intro (her own voice), then the footage clip, then her ending.

CASE: ${title || ''}
CASE CONTEXT (written by the creator, trust it):
"""${String(context || '').slice(0, 16000)}"""

THE SHORTS:
${list.map((x, i) => `--- SHORT ${i + 1} (id ${x.id}): "${x.title || ''}"
What the clip shows: ${x.description || ''}
What is said in the clip:
${String(x.transcript || '').slice(0, 2500)}`).join('\n\n')}

For each Short write:
1. "intro": 2 or 3 sentences, about 8 to 15 seconds read aloud (25 to 40 words), that tell a new viewer who knows nothing about the case what they are about to watch: who, where and when (month and year), and why this moment matters. The first sentence must hook the viewer. Don't retell what the clip shows.
2. "outro": 2 to 4 sentences, about 10 to 18 seconds read aloud (30 to 50 words), spoken right after the clip. Give a short synopsis of what this moment meant and what happened next in the case (for example what investigators found, the arrest or the charges), so the Short feels complete instead of ending abruptly. Don't reveal the final verdict or sentence. End with one short line inviting viewers to watch the full story on the channel, for example "The full case is on my channel."
- Victim-centered, factual, serious. Say "police say" or "alleged" where something is not proven; only state what the case context supports. Never sensational or gory.
- Full, flowing sentences written to be read aloud. Never use em dashes.

Return JSON: { "intros": [ { "id": the short's id, "intro": the intro, "outro": the ending } ] }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.6 });
    const intros = {};
    const clean = t => String(t || '').replace(/\s*[—–]\s*/g, ', ').trim();
    for (const x of (out && out.intros) || []) if (x && x.id && (x.intro || x.text || x.outro)) intros[String(x.id)] = { intro: clean(x.intro || x.text), outro: clean(x.outro) };
    res.json({ intros });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- TikTok: the whole case in one 1.5 to 3 minute vertical video ----------
// Unlike the YouTube Shorts (a teaser that sends people to the long video), a TikTok tells the
// complete case: who, what happened, the key footage, and how it ended.
router.post('/case/tiktok', async (req, res) => {
  try {
    const { title, context, research, files, story, targetSec = 150 } = req.body || {};
    const target = Math.max(70, Math.min(180, Number(targetSec) || 150));
    const fileText = (files || []).map(f => `=== FILE ${f.id}: ${f.name} (${f.type}, ${fmtT(f.duration || 0)} long${f.camera ? ', ' + f.camera : ''})
Speakers: ${Object.entries(f.speakers || {}).map(([k, v]) => k + ' = ' + v).join(', ')}
Summary: ${f.summary || ''}
Moments:
${(f.moments || []).filter(m => !m.sensitive).map(m => `- [${fmtT(m.start)} to ${fmtT(m.end)}] (${m.importance || '?'}/5) ${m.title}: ${m.description}${m.quote ? ` Quote: "${String(m.quote).slice(0, 200)}"` : ''}`).join('\n')}`).join('\n\n').slice(0, 300000);
    const r = research || {};
    const clipSec = Math.round(target * 0.4);
    const words = Math.round((target - clipSec) * 2.6);
    const prompt = `${STYLE}

You are writing and cutting a TikTok for the true crime channel "Crime and Psyche": ONE vertical video of about ${target} seconds that tells this WHOLE case from start to finish, built from real footage (bodycam, interrogation, 911 calls) with the creator's narration between the clips.

This is NOT a teaser. TikTok viewers will not go to YouTube, so the video must give them everything important: who the victim was, what happened, how police found out, the key evidence and moments, and how the case ended (charges, verdict, sentence, or where it stands now). Someone who watches only this video should understand the full case.

CASE: ${title || ''}
CASE CONTEXT (written by the creator, trust it over the footage analysis):
"""${String(context || '').slice(0, 20000)}"""

CASE RESEARCH:
Overview: ${r.overview || ''}
Story beats:
${(r.story_beats || []).map((b, i) => `${i + 1}. ${b.title}: ${b.description}`).join('\n')}
${story ? `\nTHE LONG-FORM VIDEO'S NARRATION (for the story arc; condense it, don't copy it):\n"""${String(story).slice(0, 8000)}"""\n` : ''}
THE FOOTAGE (every time is from the start of that file):
${fileText}

Build the TikTok:
- "hook": the on-screen text for the first seconds, under 60 characters. Makes people stay, never gory, no emojis.
- "intro": the opening narration, 2 to 3 sentences. The FIRST sentence is the hook spoken aloud: a gripping, factual line that makes people stop scrolling. Then who, where and when (month and year).
- "clips": 4 to 7 footage clips in the order things happened, each 6 to 20 seconds, about ${clipSec} seconds of footage in total. Pick the strongest moments where something important is said or happens. Start a little before the first line and end after the last line so nobody is cut off mid-sentence. Never anything graphic, and never a child's body or injuries.
- Each clip's "setup": the narration recorded right BEFORE that clip, 1 to 3 sentences. It moves the story forward to this moment and tells what the viewer is about to see, so the clip makes sense on its own. Fit in the important facts the footage doesn't show (background, evidence found later, what relatives said).
- "outro": 3 to 5 sentences after the last clip that tell how the case ended: the charges, the plea or verdict and the sentence, with dates, or where the case stands now if it isn't over. Then one closing line that honors the victim or ends on a reflective note. Do NOT tell viewers to go to YouTube or the channel for the full story.
- All narration together: about ${words} words (the intro, every setup and the outro).
- Victim-centered, factual and serious. Say "police say" or "alleged" for anything not proven in court; only state what the case context and research support. Full, flowing sentences written to be read aloud. Never use em dashes. Never use the word "fascinating".
- Write every time as a string like "1:02:03" or "4:05", in the same style as above. Never as a number of seconds.
- "title": a short name for this TikTok, for the editor.

Return JSON:
{ "title": "...", "hook": "...", "intro": "...",
  "clips": [ { "file": file id, "start": "m:ss", "end": "m:ss", "label": short label, "setup": "..." } ],
  "outro": "...",
  "notes": [ anything the creator should check before recording, for example a fact the sources don't confirm ] }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.5 });
    const clean = t => String(t || '').replace(/\s*[—–]\s*/g, ', ').trim();
    const byId = Object.fromEntries((files || []).map(f => [String(f.id), f]));
    const clips = [];
    for (const k of (out && out.clips) || []) {
      const f = k && byId[k.file];
      if (!f) continue;
      let start = parseTime(k.start), end = parseTime(k.end);
      if (start == null || end == null) continue;
      const dur = f.duration || end;
      start = Math.max(0, Math.min(start, dur)); end = Math.max(0, Math.min(end, dur));
      if (end - start < 3) continue;
      if (end - start > 40) end = start + 40;
      clips.push({ file: f.id, start, end, label: clean(k.label), setup: clean(k.setup) });
    }
    if (!clips.length) throw new Error('No footage clips came back. Try again in a moment.');
    res.json({ result: { title: clean(out.title), hook: clean(out.hook), intro: clean(out.intro), outro: clean(out.outro), clips, notes: ((out && out.notes) || []).map(clean).filter(Boolean) } });
  } catch (e) { res.status(500).json({ error: e.code === 'BLOCKED' ? 'Gemini refused this request (its safety filter). Try again, or shorten the case notes.' : e.message }); }
});

// ---------- Post details for a Short: titles, a description and hashtags ----------
router.post('/case/short-post', async (req, res) => {
  try {
    const { title, context, short, platform } = req.body || {};
    const x = short || {};
    const tiktok = platform === 'tiktok';
    const prompt = `${STYLE}

You write the post details for a vertical ${tiktok ? 'TikTok that tells a whole true crime case in about two minutes' : 'Short (YouTube Shorts, Instagram Reels)'}, made from real police footage, for the channel "Crime and Psyche".

CASE: ${title || ''}
CASE CONTEXT (written by the creator, trust it):
"""${String(context || '').slice(0, 12000)}"""

THE SHORT: "${x.title || ''}"
The creator's intro: ${x.intro || '(none)'}${x.middle ? `\nThe creator's narration between the clips: ${String(x.middle).slice(0, 3000)}` : ''}
The creator's ending: ${x.outro || '(none)'}
What is said in the clip:
${String(x.transcript || '').slice(0, 2500)}

Write:
1. "titles": 3 different title options, each under 70 characters. Clear and intriguing, built on the key person's name or the place where it fits. Serious and victim-centered, never clickbait, never gory, no ALL CAPS, no emojis, no em dashes.
2. "description": 1 or 2 short sentences (under 220 characters) that name the key people and the place and month and year for search, and say what the viewer is about to see. Do NOT reveal what happened in the end, the outcome, the verdict or the sentence. Say "police say" or "alleged" where something is not proven. ${tiktok ? 'Do not send people to YouTube or anywhere else: the video is complete on its own.' : 'Then a line: "Watch the full case on Crime and Psyche."'}
3. "hashtags": 6 to 8 hashtags without the # sign, lowercase, no spaces: always ${tiktok ? '"truecrime" and "truecrimetiktok"' : '"truecrime" and "shorts"'}, then the key names, the city or state, and fitting topic tags (for example "bodycam", "interrogation", "911call"). Never hashtags that mock or sensationalize the victim.
Never use the word "fascinating".

Return JSON: { "titles": ["...", "...", "..."], "description": "...", "hashtags": ["...", "..."] }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.7 });
    const clean = t => String(t || '').replace(/\s*[—–]\s*/g, ', ').trim();
    res.json({
      titles: ((out && out.titles) || []).map(clean).filter(Boolean).slice(0, 3),
      description: clean(out && out.description),
      hashtags: ((out && out.hashtags) || []).map(t => String(t).replace(/^#/, '').replace(/\s+/g, '').toLowerCase()).filter(Boolean).slice(0, 12),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Online research: what news and court sources say about the case ----------
router.post('/case/web-research', async (req, res) => {
  try {
    const { title, notes } = req.body || {};
    const prompt = `You are a careful true crime researcher. Use Google Search to research this real case. Prefer reliable sources: court records, police statements, established local and national news. Ignore forums, social media and speculation.

CASE: ${title || ''}
WHAT THE CREATOR ALREADY KNOWS (use it to find the right case; it may be incomplete):
"""${String(notes || '').slice(0, 12000)}"""

Rules:
- Only include facts you found in sources. If sources disagree, say so in "uncertain". Never guess.
- Use people's full names as reported. Say "alleged" for anything not proven in court.
- About the victim, keep it respectful: who they were, not graphic details.
- Write dates with the month spelled out (e.g. January 25, 2025). Never use em dashes.

Reply with ONLY a JSON object, no other text:
{
  "found": true or false (did you find this specific case?),
  "case_name": how the case is known,
  "location": city, county, state,
  "summary": one paragraph on what happened,
  "victim": { "name": "", "age": "", "about": "who they were, in 1 to 3 respectful sentences" },
  "suspect": { "name": "", "age": "", "background": "relevant background from sources" },
  "people": [ { "name": "", "role": "" } ],
  "timeline": [ { "date": "", "what": "" } ],
  "outcome": { "charges": "", "plea_or_verdict": "", "sentence": "", "status": "e.g. sentenced, awaiting trial, case closed", "dates": "key court dates" },
  "uncertain": [ things sources disagree on or that are not confirmed ]
}`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.2, search: true });
    const sources = (out && out._sources) || [];
    if (out) delete out._sources;
    res.json({ result: out, sources });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Real clock time of a moment: the file's on-screen start clock plus the time into the file
function clockAt(clock, t) {
  if (!clock) return null;
  const d = String(clock).match(/(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  const tm = String(clock).match(/(\d{1,2}):(\d{2}):(\d{2})(?:\s*([AP]M))?/i);
  if (!d || !tm) return null;
  const [y, mo, da] = d[1] ? [+d[1], +d[2], +d[3]] : [+d[6], +d[4], +d[5]];
  let h = +tm[1];
  if (tm[4]) h = h % 12 + (/p/i.test(tm[4]) ? 12 : 0);
  return Date.UTC(y, mo - 1, da, h, +tm[2], +tm[3]) + Math.round(t || 0) * 1000;
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const fmtClock = ms => { const d = new Date(ms); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`; };

// Times to seconds, real clock times worked out by the app (not guessed by the AI),
// timeline in clock order, and file ids in sentences swapped for file names
function tidyMaster(m, files) {
  if (!m || typeof m !== 'object') return m;
  const byId = Object.fromEntries(files.map(f => [String(f.id), f]));
  const sec = (v, f) => { const t = parseTime(v); return t == null ? 0 : Math.max(0, Math.min(t, (f && f.duration) || t)); };
  const names = s => typeof s === 'string' ? s.replace(/\b[a-z0-9]{10,16}\b/g, w => byId[w] ? byId[w].name : w) : s;
  for (const e of m.timeline || []) {
    const f = byId[e.file];
    e.t = sec(e.t, f);
    const at = f && clockAt(f.clock, e.t);
    if (at) { e.at = at; e.when = fmtClock(at); }
  }
  // put the clocked events in clock order, leaving the others where the AI placed them
  const tl = m.timeline || [];
  const slots = tl.map((e, i) => e.at ? i : -1).filter(i => i >= 0);
  const sorted = slots.map(i => tl[i]).sort((a, b) => a.at - b.at);
  slots.forEach((i, k) => { tl[i] = sorted[k]; });
  for (const b of m.story_beats || []) for (const src of b.sources || []) { src.start = sec(src.start, byId[src.file]); src.end = sec(src.end, byId[src.file]); }
  for (const q of m.key_quotes || []) q.t = sec(q.t, byId[q.file]);
  m.content_warnings = (m.content_warnings || []).map(c => typeof c === 'string' ? { note: c } : { ...c, t: sec(c.t, byId[c.file]), note: c.note || c.description || '' });
  m.overview = names(m.overview);
  m.open_questions = (m.open_questions || []).map(names);
  for (const p of m.people || []) p.role = names(p.role);
  for (const b of m.story_beats || []) b.description = names(b.description);
  for (const e of tl) e.what = names(e.what);
  for (const c of m.content_warnings) c.note = names(c.note);
  return m;
}

module.exports = { router, parseTime, fixTimes, clockAt, tidyMaster };
