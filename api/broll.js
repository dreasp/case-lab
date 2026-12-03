// B-roll mode: plan search terms, gather stock footage, let the AI pick the best match.

const express = require('express');
const { Readable } = require('stream');
const { generateJSON } = require('./gemini');
const src = require('./sources');

const router = express.Router();

const RULES = `Hard rules for every visual:
- It must literally show what the narrator is talking about in that sentence (the place, object, action, era or setting), not an abstract mood.
- Never violent or graphic: no weapons being used, no blood, no injuries, no dead bodies, no attacks, no sexual content, no frightened victims. For violent events, show the neutral setting instead (an empty street at night, a closed door, police car lights, a courthouse, paperwork).
- Stock sites have no footage of the real people in true crime stories, so for real people describe something visible and neutral (a man in an interrogation room seen from behind, hands signing a document).`;

// 1) Turn each sentence into stock-footage search terms
const SAFE_PLAN = { queries: ['courthouse', 'police car', 'city night'], prefer: 'video', wiki: null, blocked: true };

function planPrompt(title, script, group) {
  return `You are a video editor choosing B-roll for a YouTube documentary narration titled "${title}".
${script ? `
FULL SCRIPT (for context only):
"""${String(script).slice(0, 30000)}"""
` : ''}
${RULES}

For each numbered sentence below, write search terms for free stock sites (Pixabay). The footage will be searched as VIDEO first. Pixabay's video library is smaller than its photo library and matches best with 1 or 2 plain keywords, so keep each query short and concrete, like "movie theater", "vintage car", "interrogation room", "courthouse". Make the third query broad enough that videos will surely exist (like "police car", "city night", "judge gavel").

Return a JSON array, one object per sentence:
{"id": <same id>, "queries": [3 queries, most specific first, most general last], "prefer": "video" or "photo", "wiki": a Wikimedia Commons search for a real, named historical person, building, place or document mentioned in this sentence (for example "Earl Warren" or "Phoenix Arizona 1960s"), or null if there is none}

Prefer "video" unless the sentence is about a specific real person, document or historical moment where a photo fits better.

SENTENCES:
${group.map(s => `${s.id}: ${s.text}`).join('\n')}`;
}

// Search terms for a group of sentences. When Gemini refuses (a case involving children or sexual
// violence can trip Google's hard block), try again without the full script, then in smaller and
// smaller pieces, so only the sentences it truly won't read get general, neutral search terms.
async function planGroup(title, script, group, out, withScript) {
  try {
    const result = await generateJSON([{ text: planPrompt(title, withScript ? script : '', group) }]);
    const arr = Array.isArray(result) ? result : (result.shots || result.items || []);
    for (const s of group) {
      const r = arr.find(x => String(x.id) === String(s.id)) || {};
      const queries = (r.queries || []).map(src.cleanQuery).filter(Boolean).slice(0, 3);
      out.push(queries.length ? { id: s.id, queries, prefer: r.prefer === 'photo' ? 'photo' : 'video', wiki: r.wiki ? src.cleanQuery(r.wiki) : null } : { id: s.id, ...SAFE_PLAN, blocked: false });
    }
  } catch (e) {
    if (e.code !== 'BLOCKED') throw e;
    if (withScript) return planGroup(title, script, group, out, false);
    if (group.length === 1) { out.push({ id: group[0].id, ...SAFE_PLAN }); return; }
    const half = Math.ceil(group.length / 2);
    await planGroup(title, script, group.slice(0, half), out, false);
    await planGroup(title, script, group.slice(half), out, false);
  }
}

// 1) Turn each sentence into stock-footage search terms
// Short scripts from a long-form script: one for YouTube Shorts (a teaser that sends viewers to the
// long video) and one for TikTok (the whole case, complete on its own).
router.post('/short-scripts', async (req, res) => {
  try {
    const { title, script } = req.body || {};
    const text = String(script || '').slice(0, 60000);
    if (text.trim().length < 200) return res.status(400).json({ error: 'The script of this project is too short to make Shorts from.' });
    const prompt = `You write narration scripts for the true crime channel "Crime and Psyche", which tells real cases with respect.

Below is the script of the channel's long-form YouTube video "${title || ''}". From it, write two vertical-video scripts that the creator will record with an AI voice (ElevenLabs).

THE LONG-FORM SCRIPT:
"""${text}"""

1. "youtube": a YouTube Short of 40 to 55 seconds (about 100 to 140 words). A teaser: open with a gripping, factual hook line, give just enough of the case to make people care (who, where, when, the turning point), build to the most intriguing open question, and stop before the outcome. End with one short line sending viewers to the full video, for example "The full story is on my channel."
2. "tiktok": a TikTok of about 2 minutes (about 280 to 360 words) that tells the WHOLE case on its own, because TikTok viewers will not go to YouTube. Open with a gripping, factual hook line, then who the victim was, what happened, how police found out, the key evidence and turning points, and how it ended (charges, verdict, sentence with dates, or where it stands now). Close with one line that honors the victim or ends on a reflective note. Never tell viewers to go to YouTube or the channel for the rest.
For each, also write "hook": on-screen text for the first seconds, under 60 characters.

Rules for both:
- Only use facts that are in the long-form script. Keep "alleged" and "police say" wherever the script uses them.
- Victim-centered, factual and serious. Never gory or sensational: describe violence briefly and plainly, without graphic detail.
- Full, flowing sentences written to be read aloud. Put each paragraph (2 to 4 sentences) on its own line, with an empty line between paragraphs.
- Never use em dashes. Never use the word "fascinating". No headings, labels, stage directions or emojis in the scripts.

Return JSON: { "youtube": { "hook": "...", "script": "..." }, "tiktok": { "hook": "...", "script": "..." } }`;
    const out = await generateJSON([{ text: prompt }], { temperature: 0.6 });
    const clean = t => String(t || '').replace(/\s*[—–]\s*/g, ', ').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
    const pick = x => ({ hook: clean(x && x.hook), script: clean(x && x.script) });
    const result = { youtube: pick(out && out.youtube), tiktok: pick(out && out.tiktok) };
    if (!result.youtube.script && !result.tiktok.script) throw new Error('Nothing came back. Try again in a moment.');
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.code === 'BLOCKED' ? 'Gemini refused this script (its safety filter). Try again in a moment.' : e.message }); }
});

router.post('/plan', async (req, res) => {
  try {
    const { title = '', script = '', shots = [] } = req.body || {};
    if (!shots.length) return res.status(400).json({ error: 'No sentences sent.' });
    const out = [];
    for (let i = 0; i < shots.length; i += 100) await planGroup(title, script, shots.slice(i, i + 100), out, true);
    res.json({ shots: out, blocked: out.filter(x => x.blocked).length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Your own photos and videos: which sentence each one fits best (text only, very cheap)
const STOP = new Set('the and with from that this when where what about into over under after before their there they them his her him she he was were has had have for are our your you its photo picture video clip footage image shot of on in at to a an by'.split(' '));
const words = t => String(t || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));

// Free backup: the sentence that shares the most words with the file's name (names count double)
function matchByName(item, sentences) {
  const nameWords = words(item.name);
  const caps = new Set((String(item.name).match(/\b[A-Z][a-z]+/g) || []).map(w => w.toLowerCase()));
  if (!nameWords.length) return null;
  let best = null, bestScore = 0;
  for (const s of sentences) {
    const sw = new Set(words(s.text));
    let score = 0;
    for (const w of nameWords) if (sw.has(w)) score += caps.has(w) ? 2 : 1;
    if (score > bestScore) { best = s; bestScore = score; }
  }
  return bestScore >= 2 ? { sentence: best.id, why: 'Matched by the words in its name', score: 1 } : null;
}

function placePrompt(title, sentences, items, part) {
  return `You are a video editor for a YouTube true crime documentary titled "${title}". The creator has her own photos and video clips (named by her) and wants each one placed where it fits the narration best.

${part ? 'PART OF THE NARRATION' : 'NARRATION'}, one sentence per line (id, start time in seconds, text):
${sentences.map(s => `${s.id} [${Math.round(s.start)}s]: ${String(s.text).slice(0, 400)}`).join('\n')}

HER FILES (id, photo or video, length, her name for it):
${items.map(i => `${i.id}: ${i.type}${i.dur ? ' ' + Math.round(i.dur) + 's' : ''}, "${String(i.name).slice(0, 200)}"`).join('\n')}

For each file choose the ONE sentence where it should appear:
- The sentence that talks about what the file shows (the person, place, object, document or moment). Prefer the first time it is introduced or the moment it matters most.
- A photo of a person goes where that person is introduced or first described. A photo of a place goes where the place comes up. A video of an event (a show, a call, bodycam, interview, news clip) goes where the narration reaches that event.
- Spread the files out: avoid giving two files the same sentence unless both clearly belong there.
${part ? '- This is only part of the narration: leave out any file that does not clearly fit one of THESE sentences.' : '- If nothing fits at all, still pick the closest sentence and say so in "why".'}
- "score": 3 = this sentence is clearly about what the file shows, 2 = good fit, 1 = loose fit.

Return JSON: { "placements": [ { "item": "<file id>", "sentence": <sentence id>, "score": 1-3, "why": "<short reason>" } ] }`;
}

// Asks Gemini for placements; when it refuses (some cases trip Google's hard block), it asks again
// about smaller parts of the narration, skipping only the parts it won't read
async function placeIn(title, sentences, items, part, found) {
  try {
    const out = await generateJSON([{ text: placePrompt(title, sentences, items, part) }], { temperature: 0.2 });
    const list = (out && (out.placements || out.items)) || (Array.isArray(out) ? out : []);
    const ids = new Set(sentences.map(s => String(s.id)));
    for (const p of list) {
      if (!p || !items.some(i => String(i.id) === String(p.item)) || !ids.has(String(p.sentence))) continue;
      (found[p.item] = found[p.item] || []).push({ sentence: p.sentence, why: String(p.why || '').slice(0, 200), score: Number(p.score) || 2 });
    }
  } catch (e) {
    if (e.code !== 'BLOCKED') throw e;
    if (sentences.length <= 3) return 1;
    const size = part ? Math.ceil(sentences.length / 2) : 40;
    let skipped = 0;
    for (let i = 0; i < sentences.length; i += size) skipped += await placeIn(title, sentences.slice(i, i + size), items, true, found) || 0;
    return skipped;
  }
  return 0;
}

router.post('/place', async (req, res) => {
  try {
    const { title = '', sentences = [], items = [] } = req.body || {};
    if (!items.length || !sentences.length) return res.status(400).json({ error: 'Nothing to place.' });
    const list = sentences.slice(0, 1500);
    const found = {};
    const skipped = await placeIn(title, list, items, false, found);
    const order = new Map(list.map((s, i) => [String(s.id), i]));
    const placements = {};
    for (const it of items) {
      const opts = found[it.id] || [];
      // the strongest fit; between equals, the earliest in the narration
      opts.sort((a, b) => b.score - a.score || order.get(String(a.sentence)) - order.get(String(b.sentence)));
      placements[it.id] = opts[0] || matchByName(it, list);
      if (!placements[it.id]) delete placements[it.id];
    }
    res.json({ placements, skipped });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 2) Search the stock sites for each sentence: videos first, photos only as a backup
router.post('/candidates', async (req, res) => {
  try {
    const shots = (req.body && req.body.shots) || [];
    const results = {};
    const errors = new Set();
    const safe = async p => { try { return await p; } catch (e) { if (/rate limit/i.test(e.message)) throw e; errors.add(e.message); return []; } };
    for (const s of shots.slice(0, 8)) {
      const seen = new Set();
      const videos = [], photos = [], wiki = [];
      const add = (to, arr) => { for (const c of arr) if (!seen.has(c.key)) { seen.add(c.key); to.push(c); } };
      const queries = s.queries || [];
      // Videos from every search term first
      for (const q of queries) {
        if (videos.length >= 7) break;
        add(videos, await safe(src.pixabayVideos(q, 6)));
      }
      // Real historical people, places and documents from Wikimedia
      if (s.wiki) add(wiki, await safe(src.wikimedia(s.wiki, 3)));
      // Stock photos only when there are too few videos
      if (videos.length < 3) {
        for (const q of queries) {
          if (photos.length >= 4) break;
          add(photos, await safe(src.pixabayPhotos(q, 3)));
        }
      }
      results[s.id] = [...videos, ...wiki, ...photos].slice(0, 10);
    }
    res.json({ results, errors: [...errors] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Manual search from the review screen
router.post('/search', async (req, res) => {
  try {
    const q = src.cleanQuery(req.body && req.body.q);
    if (!q) return res.json({ results: [] });
    const [v, p, w] = await Promise.all([
      src.pixabayVideos(q, 10).catch(() => []),
      src.pixabayPhotos(q, 8).catch(() => []),
      src.wikimedia(q, 6).catch(() => []),
    ]);
    res.json({ results: [...v, ...p, ...w] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function thumbData(url) {
  if (!src.allowedHost(url)) return null;
  try {
    const r = await fetch(url, { headers: src.BROWSER_HEADERS });
    if (!r.ok) return null;
    const type = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
    if (!/^image\//.test(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024) return null;
    return { mime_type: type, data: buf.toString('base64') };
  } catch (e) { return null; }
}

// 3) The AI looks at the thumbnails and picks the best one per sentence
router.post('/pick', async (req, res) => {
  try {
    const { title = '', shots = [] } = req.body || {};
    const parts = [{ text: `You are a careful video editor picking B-roll for a YouTube documentary titled "${title}".
For each SHOT you get the narration sentence and numbered candidate thumbnails from free stock sites.

${RULES}
- Reject candidates with big watermarks, unrelated text overlays, or obviously wrong era or country when the sentence is clearly about a specific time and place.
- STRONGLY prefer moving VIDEO. Choose a photo only when no video reasonably fits the sentence.
- Exception: a Wikimedia photo of the real, named person, building, place or document the sentence is about beats a generic video.
- "alt" should also be a video whenever one fits.
- A slightly generic but accurate visual is better than a specific but wrong one.
- If no candidate fits, use -1.

Answer with a JSON array, one object per shot:
{"id": <shot id>, "best": <candidate number or -1>, "alt": <second choice number or -1>, "why": "<max 12 words>"}` }];

    for (const s of shots) {
      parts.push({ text: `\n=== SHOT ${s.id} (${Math.round(s.duration || 0)}s) ===\nNarration: "${s.text}"` });
      const cands = (s.candidates || []).slice(0, 10);
      // If a preview won't load, try the photo itself
      const imgs = await Promise.all(cands.map(async c => (c.thumb && await thumbData(c.thumb)) ||
        (c.type === 'photo' ? await thumbData(c.fallback || c.url) : null)));
      cands.forEach((c, i) => {
        const label = `Candidate ${i} (${c.type.toUpperCase()}${c.duration ? ', ' + c.duration + 's' : ''}, ${c.source}, tags: ${String(c.tags || '').slice(0, 80)})`;
        if (imgs[i]) {
          parts.push({ text: label + ':' });
          parts.push({ inline_data: imgs[i] });
        } else {
          parts.push({ text: label + ': [no preview image, judge by the tags]' });
        }
      });
    }
    let arr;
    try {
      const result = await generateJSON(parts, { temperature: 0.1, images: true });
      arr = Array.isArray(result) ? result : (result.shots || []);
    } catch (e) {
      if (e.code !== 'BLOCKED') throw e;
      // Gemini refused to look at this batch: use the top video search result instead of leaving shots empty
      const picks = {};
      for (const s of shots) {
        const cands = s.candidates || [];
        const v = cands.findIndex(c => c.type === 'video');
        const best = v >= 0 ? v : (cands.length ? 0 : -1);
        picks[s.id] = { best, alt: -1, why: 'Top search result (AI review was blocked), check this one' };
      }
      return res.json({ picks, warning: e.message });
    }
    const picks = {};
    for (const s of shots) {
      const r = arr.find(x => String(x.id) === String(s.id)) || {};
      const n = (s.candidates || []).length;
      const ok = v => Number.isInteger(v) && v >= 0 && v < n ? v : -1;
      picks[s.id] = { best: ok(r.best), alt: ok(r.alt), why: String(r.why || '').slice(0, 120) };
    }
    res.json({ picks });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Fresh link for a Pixabay item (their photo links expire after a day)
router.post('/refresh', async (req, res) => {
  try {
    const { type, id } = req.body || {};
    const url = await src.pixabayById(type, id);
    res.json({ url });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pass stock footage through to the browser so it can be drawn into the video
router.get('/media', async (req, res) => {
  const urls = [String(req.query.u || ''), String(req.query.f || '')].filter(Boolean);
  if (!urls.every(src.allowedHost)) return res.status(400).send('Source not allowed');
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    const headers = { ...src.BROWSER_HEADERS };
    if (req.headers.range) headers.Range = req.headers.range;
    let r;
    // Try the main link (waiting a little if the site says "too many requests"), then the backup link
    outer: for (const u of urls) {
      for (const wait of [0, 1500, 4000, 8000]) {
        if (wait) await sleep(wait);
        r = await fetch(u, { headers, signal: ac.signal });
        if (r.ok) break outer;
        if (r.status !== 429 && r.status < 500) break;
      }
    }
    res.status(r.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (!r.body) return res.end();
    Readable.fromWeb(r.body).on('error', () => res.end()).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).send('Could not load media');
    else res.end();
  }
});

// Check page: open /api/check in the browser to see what each source answers
router.get('/check', async (req, res) => {
  const out = {
    pixabayKey: src.pixabayKeyInfo(),
    geminiKeySet: !!process.env.GEMINI_API_KEY,
  };
  const test = async (name, fn) => {
    try {
      const r = await fn();
      const first = r[0] || {};
      out[name] = { found: r.length, firstThumb: first.thumb || null };
      if (first.thumb) out[name].thumbLoads = !!(await thumbData(first.thumb));
      for (const [label, u] of [['file', first.url], ['backupFile', first.fallback]]) {
        if (!u) continue;
        try {
          const m = await fetch(u, { headers: { ...src.BROWSER_HEADERS, Range: 'bytes=0-1000' } });
          out[name][label + 'Loads'] = m.ok;
          out[name][label + 'Status'] = m.status;
        } catch (e) { out[name][label + 'Loads'] = false; out[name][label + 'Error'] = e.message; }
      }
    } catch (e) { out[name] = { error: e.message }; }
  };
  await test('pixabayVideos', () => src.pixabayVideos('police car', 3));
  await test('pixabayPhotos', () => src.pixabayPhotos('police car', 3));
  await test('wikimedia', () => src.wikimedia('Supreme Court building', 2));
  out.lastPixabayError = src.getLastPixabayError();
  res.json(out);
});

module.exports = { router };
