// Blurring faces. The app looks for faces in a clip (YuNet face detector, runs in the browser, no
// AI cost) and follows each face as it moves. You tick which ones to blur. Faces the detector
// misses (people filmed from above, turned away) can be added by drawing a box; the app then
// follows that spot through the clip.
//
// Saved per file as f.faces = { tracks: [{ id, name, manual, thumb, pts: [[t, x, y, w, h]] }], blur: { id: true } }
// x/y/w/h are shares of the picture (0..1), t is seconds in the file. Blurring applies wherever that
// file is shown (clips and footage under narration), in the preview and the exported video.

const $ = id => document.getElementById(id);
let X = null;
export function initFaces(helpers) { X = helpers; wire(); }

const STEP = 1 / 3;    // look at 3 pictures a second
const FW = 1280;       // pictures are looked at this wide
let ort = null, session = null;

async function detector() {
  if (session) return session;
  ort = await import('/vendor/ort/ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = '/vendor/ort/';
  ort.env.wasm.numThreads = 1;
  session = await ort.InferenceSession.create('/vendor/yunet/face_detection_yunet_2023mar.onnx', { executionProviders: ['wasm'] });
  return session;
}

// One 640 x 640 square of the picture -> faces [score, x, y, w, h] in its pixels
const sq = document.createElement('canvas'); sq.width = sq.height = 640;
const sqx = sq.getContext('2d', { willReadFrequently: true });
async function detectSquare(src, sx, sy, sw, sh, k) {
  sqx.fillStyle = '#000'; sqx.fillRect(0, 0, 640, 640);
  sqx.drawImage(src, sx, sy, sw, sh, 0, 0, sw * k, sh * k);
  const px = sqx.getImageData(0, 0, 640, 640).data;
  const N = 640 * 640, data = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) { data[i] = px[i * 4 + 2]; data[N + i] = px[i * 4 + 1]; data[2 * N + i] = px[i * 4]; } // BGR
  const out = await session.run({ input: new ort.Tensor('float32', data, [1, 3, 640, 640]) });
  const res = [];
  for (const st of [8, 16, 32]) {
    const cols = 640 / st, cls = out['cls_' + st].data, obj = out['obj_' + st].data, bb = out['bbox_' + st].data;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < 0.55) continue;
      const r = Math.floor(i / cols), c = i % cols;
      const cx = (c + bb[i * 4]) * st, cy = (r + bb[i * 4 + 1]) * st, w = Math.exp(bb[i * 4 + 2]) * st, h = Math.exp(bb[i * 4 + 3]) * st;
      res.push([score, sx + (cx - w / 2) / k, sy + (cy - h / 2) / k, w / k, h / k]);
    }
  }
  return res;
}

const iou = (a, b) => {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / (a[2] * a[3] + b[2] * b[3] - i || 1);
};

// Faces in a picture (canvas FW wide): the whole picture, plus overlapping squares for small faces
async function detectFrame(cv) {
  await detector();
  const W = cv.width, H = cv.height;
  const all = [];
  const k = 640 / Math.max(W, H);
  all.push(...await detectSquare(cv, 0, 0, W, H, k));
  const xs = W > 640 ? [0, (W - 640) / 2, W - 640] : [0];
  const ys = H > 640 ? [0, H - 640] : [0];
  for (const y of ys) for (const x of xs) all.push(...await detectSquare(cv, x, y, Math.min(640, W), Math.min(640, H), 1));
  all.sort((a, b) => b[0] - a[0]);
  const keep = [];
  for (const d of all) if (!keep.some(q => iou(q.slice(1), d.slice(1)) > 0.3)) keep.push(d);
  return keep.map(d => ({ score: d[0], box: [d[1] / W, d[2] / H, d[3] / W, d[4] / H] }));
}

// ---------- reading pictures from the clip ----------
let F = null; // { f, a, b, video, cv, url, note }
const cv = document.createElement('canvas');
const cvx = cv.getContext('2d', { willReadFrequently: true });

// Opens the video for the part a..b of the file. Remembers what worked, so moving to another part
// of the same file is quick (only files the browser can't play need converting again).
async function openSource(f, a, b) {
  const video = $('fdVideo');
  const tryUrl = url => new Promise(ok => {
    if (!url) return ok(false);
    if (video.src === url && video.readyState >= 2) return ok(true);
    let done = false;
    const end = v => { if (done) return; done = true; video.onloadeddata = video.onerror = null; ok(v); };
    video.onloadeddata = () => end(video.videoWidth > 0);
    video.onerror = () => end(false);
    video.src = url;
    setTimeout(() => end(false), 15000);
  });
  F.offset = 0;
  F.coarse = false;
  if (F.src === 'orig' && await tryUrl(F.origUrl)) return '';
  if (F.src === 'proxy' && await tryUrl(F.proxyUrl)) { F.coarse = true; return F.proxyNote; }
  // 1) the original, if it's linked on this computer and the browser can play it
  const file = await X.getLocalFile(f).catch(() => null);
  if (file) {
    if (F.src !== 'convert') {
      const url = URL.createObjectURL(file);
      F.urls.push(url);
      if (await tryUrl(url)) { F.src = 'orig'; F.origUrl = url; return ''; }
    }
    // 2) a format the browser can't play (WMV, police recorder files): convert just this part
    status('Converting this part of the file so it can be checked…');
    try {
      const { convertRange } = await import('./convert.js');
      const blob = await convertRange(file, a, b - a + 0.5, { video: true, onProgress: p => status(`Converting this part of the file so it can be checked… ${Math.round(p * 100)}%`) });
      const u2 = URL.createObjectURL(blob);
      F.urls.push(u2);
      F.offset = a;
      if (await tryUrl(u2)) { F.src = 'convert'; return ''; }
    } catch (e) { /* try the analysis copy */ }
  }
  // 3) the small analysis copy in the cloud
  // (downloaded first: a picture read straight from the cloud can't be checked for faces)
  const [u] = f.proxyKey ? await X.signedUrls([f.proxyKey]) : [];
  let local = null;
  if (u) {
    status('Downloading the analysis copy…');
    try { const r = await fetch(u); if (r.ok) { local = URL.createObjectURL(await r.blob()); F.urls.push(local); } } catch (e) { /* not reachable */ }
  }
  if (await tryUrl(local)) {
    F.src = 'proxy'; F.proxyUrl = local; F.coarse = true;
    F.proxyNote = 'The original file is not linked on this computer, so the small analysis copy (1 picture a second) is used. Small faces may be missed: link the original (Files tab, "Find it") for better results.';
    return F.proxyNote;
  }
  throw new Error('The video could not be opened. Link the original file on the Files tab first.');
}

function seek(t) {
  const v = $('fdVideo');
  const want = Math.max(0, t - F.offset);
  return new Promise(ok => {
    if (Math.abs(v.currentTime - want) < 0.01 && v.readyState >= 2) return ok();
    const done = () => { v.removeEventListener('seeked', done); ok(); };
    v.addEventListener('seeked', done);
    v.currentTime = want;
    setTimeout(done, 5000);
  });
}

async function grab(t) {
  await seek(t);
  const v = $('fdVideo');
  cv.width = FW; cv.height = Math.round(FW * v.videoHeight / v.videoWidth);
  cvx.drawImage(v, 0, 0, cv.width, cv.height);
  return cv;
}

function thumbOf(c, box) {
  const t = document.createElement('canvas'); t.width = t.height = 72;
  const [x, y, w, h] = box, m = 0.35;
  const s = Math.max(w * c.width, h * c.height) * (1 + m * 2);
  const cx = (x + w / 2) * c.width, cy = (y + h / 2) * c.height;
  t.getContext('2d').drawImage(c, cx - s / 2, cy - s / 2, s, s, 0, 0, 72, 72);
  return t.toDataURL('image/jpeg', 0.7);
}

// ---------- finding faces automatically ----------
let stopFlag = false;
async function scan() {
  const { f, a, b } = F;
  stopFlag = false;
  busy(true);
  try {
    status('Loading the face finder…');
    await detector();
    const found = []; // { pts, best, thumb, last }
    const times = [];
    for (let t = a; t <= b + 0.001; t += STEP) times.push(Math.round(t * 100) / 100);
    for (let k = 0; k < times.length; k++) {
      if (stopFlag) throw new Error('Stopped');
      const t = times[k];
      const c = await grab(t);
      const dets = await detectFrame(c);
      for (const d of dets) {
        let best = null, bestScore = 0;
        for (const tr of found) {
          const [lt, ...lb] = tr.pts[tr.pts.length - 1];
          if (t - lt > 2.5 || lt === t) continue;
          const ov = iou(lb, d.box);
          const dist = Math.hypot((lb[0] + lb[2] / 2) - (d.box[0] + d.box[2] / 2), (lb[1] + lb[3] / 2) - (d.box[1] + d.box[3] / 2)) / Math.max(lb[2], lb[3], d.box[2], d.box[3]);
          const sc = ov > 0.15 ? 1 + ov : dist < 0.9 ? 1 - dist : 0;
          if (sc > bestScore) { bestScore = sc; best = tr; }
        }
        const pt = [t, ...d.box.map(v => Math.round(v * 10000) / 10000)];
        if (best) { best.pts.push(pt); if (d.score > best.best) { best.best = d.score; best.thumb = thumbOf(c, d.box); } }
        else found.push({ pts: [pt], best: d.score, thumb: thumbOf(c, d.box) });
      }
      status(`Looking for faces… ${Math.round((k + 1) / times.length * 100)}% · ${found.filter(x => x.pts.length >= 2).length} found so far`);
      if (k % 4 === 0) drawFrame(c, t);
    }
    // Someone who turns away or is hidden for a few seconds comes back as a "new" face: join them
    // to the face that was last seen in the same spot, so one tick blurs them through the whole clip
    found.sort((x, y) => x.pts[0][0] - y.pts[0][0]);
    for (let i = 0; i < found.length; i++) {
      const A = found[i];
      for (let j = i + 1; j < found.length; j++) {
        const B = found[j];
        const ea = A.pts[A.pts.length - 1], sb = B.pts[0];
        const gap = sb[0] - ea[0];
        if (gap <= 0 || gap > 20) continue;
        const size = Math.max(ea[3], ea[4], sb[3], sb[4]);
        const dist = Math.hypot((ea[1] + ea[3] / 2) - (sb[1] + sb[3] / 2), (ea[2] + ea[4] / 2) - (sb[2] + sb[4] / 2)) / size;
        const ratio = (sb[3] * sb[4]) / Math.max(1e-6, ea[3] * ea[4]);
        if (dist > 1.1 || ratio < 0.4 || ratio > 2.5) continue;
        // nobody else is in that spot in between
        if (found.some(C => C !== A && C !== B && C.pts.some(q => q[0] > ea[0] && q[0] < sb[0] && Math.hypot((q[1] + q[3] / 2) - (sb[1] + sb[3] / 2), (q[2] + q[4] / 2) - (sb[2] + sb[4] / 2)) / size < 0.8))) continue;
        A.pts.push(...B.pts);
        if (B.best > A.best) { A.best = B.best; A.thumb = B.thumb; }
        found.splice(j, 1);
        j = i; // look again from the new end
      }
    }
    const keep = found.filter(x => x.pts.length >= Math.min(3, times.length)).sort((x, y) => y.pts.length - x.pts.length).slice(0, 12);
    // replaces faces found earlier in this part of the file (faces you drew stay)
    const data = faces(f);
    // (a person who is also blurred in other parts only loses their points inside this clip)
    for (const tr of data.tracks) if (!tr.manual) tr.pts = tr.pts.filter(p => p[0] < a - 0.5 || p[0] > b + 0.5);
    data.tracks = data.tracks.filter(tr => tr.manual || tr.pts.length);
    let n = data.tracks.length;
    for (const x of keep) data.tracks.push({ id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: `Person ${++n}`, thumb: x.thumb, pts: x.pts });
    cleanBlur(data);
    await X.save();
    status(keep.length ? `Found ${keep.length} face${keep.length === 1 ? '' : 's'}. Tick the ones to blur. If someone was missed (for example filmed from above), draw a box around their face on the picture.` : 'No faces were found automatically. You can draw a box around a face on the picture, and the app will follow it.');
  } catch (e) {
    status(e.message === 'Stopped' ? 'Stopped.' : 'Finding faces stopped: ' + e.message);
  } finally {
    busy(false);
    renderList();
    show(+$('fdTime').value);
  }
}

// ---------- following a box you drew ----------
const G = 320; // follows in a small gray picture this wide
function gray(c) {
  const h = Math.round(G * c.height / c.width);
  const t = document.createElement('canvas'); t.width = G; t.height = h;
  const tx = t.getContext('2d', { willReadFrequently: true });
  tx.drawImage(c, 0, 0, G, h);
  const d = tx.getImageData(0, 0, G, h).data, g = new Float32Array(G * h);
  for (let i = 0; i < g.length; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
  return { g, w: G, h };
}
function patch(img, x, y, w, h) {
  const p = new Float32Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) p[j * w + i] = img.g[Math.min(img.h - 1, Math.max(0, y + j)) * img.w + Math.min(img.w - 1, Math.max(0, x + i))];
  let m = 0; for (const v of p) m += v; m /= p.length;
  let s = 0; for (let i = 0; i < p.length; i++) { p[i] -= m; s += p[i] * p[i]; }
  return { p, n: Math.sqrt(s) || 1, w, h };
}
// How much the face in `box` looks like the template (the person's face as seen before), -1..1
function likeness(img, tpl, box) {
  const p = patch(img, Math.round(box[0] * img.w + (box[2] * img.w - tpl.w) / 2), Math.round(box[1] * img.h + (box[3] * img.h - tpl.h) / 2), tpl.w, tpl.h);
  let dot = 0;
  for (let i = 0; i < p.p.length; i++) dot += p.p[i] * tpl.p[i];
  return dot / (p.n * tpl.n);
}

function match(img, tpl, x0, y0, r) {
  let best = { x: x0, y: y0, s: -1 };
  for (let y = y0 - r; y <= y0 + r; y += 1) {
    for (let x = x0 - r; x <= x0 + r; x += 1) {
      if (x < 0 || y < 0 || x + tpl.w > img.w || y + tpl.h > img.h) continue;
      let m = 0;
      for (let j = 0; j < tpl.h; j++) { const o = (y + j) * img.w + x; for (let i = 0; i < tpl.w; i++) m += img.g[o + i]; }
      m /= tpl.w * tpl.h;
      let dot = 0, ss = 0;
      for (let j = 0; j < tpl.h; j++) { const o = (y + j) * img.w + x; for (let i = 0; i < tpl.w; i++) { const v = img.g[o + i] - m; dot += v * tpl.p[j * tpl.w + i]; ss += v * v; } }
      const s = dot / ((Math.sqrt(ss) || 1) * tpl.n);
      if (s > best.s) best = { x, y, s };
    }
  }
  return best;
}

async function follow(box, t0) {
  const { f, a, b } = F;
  stopFlag = false;
  busy(true);
  try {
    const first = await grab(t0);
    const thumb = thumbOf(first, box);
    const img0 = gray(first);
    const bw = Math.max(6, Math.round(box[2] * img0.w)), bh = Math.max(6, Math.round(box[3] * img0.h));
    const pts = [[t0, ...box]];
    const total = Math.round((b - a) / STEP);
    let done = 0;
    for (const dir of [1, -1]) {
      let tpl = patch(img0, Math.round(box[0] * img0.w), Math.round(box[1] * img0.h), bw, bh);
      let x = Math.round(box[0] * img0.w), y = Math.round(box[1] * img0.h);
      for (let t = t0 + dir * STEP; dir > 0 ? t <= b + 0.001 : t >= a - 0.001; t += dir * STEP) {
        if (stopFlag) throw new Error('Stopped');
        const img = gray(await grab(t));
        const m = match(img, tpl, x, y, Math.max(4, Math.round(Math.max(bw, bh) * 0.6)));
        if (m.s > 0.35) { x = m.x; y = m.y; }
        if (m.s > 0.75) { const np = patch(img, x, y, bw, bh); for (let i = 0; i < tpl.p.length; i++) tpl.p[i] = tpl.p[i] * 0.85 + np.p[i] * 0.15; let s = 0; for (const v of tpl.p) s += v * v; tpl.n = Math.sqrt(s) || 1; }
        pts.push([Math.round(t * 100) / 100, x / img.w, y / img.h, bw / img.w, bh / img.h].map((v, i) => i ? Math.round(v * 10000) / 10000 : v));
        status(`Following the face you drew… ${Math.round(++done / total * 100)}%`);
      }
    }
    pts.sort((p, q) => p[0] - q[0]);
    const data = faces(f);
    const id = 'm' + Date.now().toString(36);
    data.tracks.push({ id, name: `Person ${data.tracks.length + 1}`, manual: true, thumb, pts });
    setBlur(data, data.tracks[data.tracks.length - 1], F.a, F.b, true); // you drew it, so it's blurred straight away (in this clip)
    await X.save();
    status('Added and blurred. Move the slider to check it follows the face. Untick it if it looks wrong, or draw it again.');
  } catch (e) {
    status(e.message === 'Stopped' ? 'Stopped.' : 'Following the face stopped: ' + e.message);
  } finally {
    busy(false);
    renderList();
    show(+$('fdTime').value);
  }
}

// ---------- the same people in every other part that uses this file ----------
// For each blurred person, starts from where they were last seen and follows them through every
// other stretch of this file used in the video (other clips and the footage under narration).
// is this person followed through the stretch a..b already?
const covers = (tr, a, b) => tr.pts.some(p => p[0] <= a + 1.2) && tr.pts.some(p => p[0] >= b - 1.2) && tr.pts.filter(p => p[0] >= a && p[0] <= b).length >= Math.max(1, (b - a) / 2.5);

// Follows people from where they were last seen into the stretch a..b of the file (their points
// there are replaced). tick(seconds) reports progress.
// seed: the clip this stretch leads into ({ side: 'end', clip: [a, b] }) or follows ({ side: 'start' }):
// the person is then followed from their face in that clip only, never from points somewhere else
// in the file (which may be on the wrong person).
async function followRange(f, who, a, b, tick, seed) {
  const step = F.coarse ? 1 : STEP;
  // where each person was seen nearest to this stretch, and what they looked like there
  const st = [];
  for (const tr of who) {
    const inClip = seed ? tr.pts.filter(p => p[0] >= seed.clip[0] - 0.01 && p[0] <= seed.clip[1] + 0.01) : [];
    const edge = seed && seed.side === 'end' ? b : a;
    const pool = inClip.length ? inClip : tr.pts.filter(p => p[0] < a - 0.01 || p[0] > b + 0.01);
    const list = pool.length ? pool : tr.pts;
    const near = list.reduce((x, p) => {
      const d = q => (inClip.length ? Math.abs(q[0] - edge) : Math.min(Math.abs(q[0] - a), Math.abs(q[0] - b)));
      return d(p) < d(x) ? p : x;
    });
    st.push({ tr, box: near.slice(1), pts: [], lost: 0, tpl: null, src: near[0] });
  }
  // Go from where they were last seen: a stretch right before a clip (the footage under a narration
  // that leads into it) is followed backwards from the start of the clip, picture by picture, so the
  // blur stays on the same person instead of jumping to someone who looks alike at the far end.
  const back = st.length && st.every(x => x.src >= b - 0.5);
  const t0 = back ? b : a;
  // right next to where they were seen: keep to that spot; farther away: look for the face that looks most like them
  for (const x of st) x.fresh = Math.abs(x.src - t0) > 2.5;
  // the look of each person comes from the nearest moment they were seen (may be another stretch)
  for (const x of st) {
    if (x.src >= a - 0.01 && x.src <= b + 0.01) continue;
    await openSource(f, Math.max(0, x.src - 0.5), x.src + 0.5);
    const g = gray(await grab(x.src));
    x.tpl = patch(g, Math.round(x.box[0] * g.w), Math.round(x.box[1] * g.h), Math.max(6, Math.round(x.box[2] * g.w)), Math.max(6, Math.round(x.box[3] * g.h)));
  }
  await openSource(f, a, b);
  const times = [];
  for (let t = a; t <= b + 0.001; t += step) times.push(t);
  if (back) times.reverse();
  for (const t of times) {
    if (stopFlag) throw new Error('Stopped');
    const c = await grab(t);
    const g = gray(c);
    const dets = who.some(tr => !tr.manual) ? await detectFrame(c) : [];
    const taken = new Set(); // each face found belongs to one person only
    for (const x of st) {
      const bw = Math.max(6, Math.round(x.box[2] * g.w)), bh = Math.max(6, Math.round(x.box[3] * g.h));
      let bx = Math.round(x.box[0] * g.w), by = Math.round(x.box[1] * g.h), ok = false;
      // a face the finder sees that looks like this person (and, after the first picture, is near
      // where they were): at the start of a part the nearest face may be someone else
      if (!x.tr.manual) {
        let best = null, bs = 0;
        for (const d of dets) {
          if (taken.has(d)) continue;
          const dist = Math.hypot((x.box[0] + x.box[2] / 2) - (d.box[0] + d.box[2] / 2), (x.box[1] + x.box[3] / 2) - (d.box[1] + d.box[3] / 2)) / Math.max(x.box[2], x.box[3]);
          const look = x.tpl ? likeness(g, x.tpl, d.box) : 0.5;
          let sc;
          if (x.fresh) sc = look > 0.3 ? look + (dist < 2.5 ? 0.3 * (1 - dist / 2.5) : 0) : 0;
          else sc = (iou(x.box, d.box) > 0.1 ? 2 : dist < 1.2 ? 1 - dist / 3 : 0) * (look > 0.1 ? 1 : 0.2);
          if (sc > bs) { bs = sc; best = d; }
        }
        if (best && bs > (x.fresh ? 0.35 : 0.2)) { x.box = best.box.slice(); taken.add(best); ok = true; }
      }
      if (!ok) {
        if (!x.tpl) x.tpl = patch(g, bx, by, bw, bh);
        const m = match(g, x.tpl, bx, by, Math.max(4, Math.round(Math.max(bw, bh) * (x.fresh ? 1.2 : 0.6))));
        if (m.s > 0.35) { x.box = [m.x / g.w, m.y / g.h, bw / g.w, bh / g.h]; ok = true; }
      }
      if (ok) {
        x.lost = 0;
        const np = patch(g, Math.round(x.box[0] * g.w), Math.round(x.box[1] * g.h), bw, bh);
        if (!x.tpl || x.tpl.p.length !== np.p.length) x.tpl = np;
        else { for (let i = 0; i < x.tpl.p.length; i++) x.tpl.p[i] = x.tpl.p[i] * 0.85 + np.p[i] * 0.15; let q = 0; for (const v of x.tpl.p) q += v * v; x.tpl.n = Math.sqrt(q) || 1; }
      } else x.lost += step;
      if (ok || x.lost <= 3) x.pts.push([Math.round(t * 100) / 100, ...x.box.map(v => Math.round(v * 10000) / 10000)]);
    }
    for (const x of st) x.fresh = false;
    if (tick) tick(step);
  }
  for (const x of st) {
    x.tr.pts = x.tr.pts.filter(p => p[0] < a - 0.01 || p[0] > b + 0.01).concat(x.pts).sort((p, q) => p[0] - q[0]);
  }
  return st.map(x => ({ tr: x.tr, found: x.pts.length }));
}

// The clip that this stretch of footage leads into (narration before a clip) or comes right after
function seedOf(f, a, b) {
  const used = X.footageRanges ? X.footageRanges(f) : [];
  const clips = used.filter(r => r.kind === 'clip');
  if (clips.some(r => Math.abs(r.a - a) < 0.3 && Math.abs(r.b - b) < 0.3)) return null; // this is a clip itself
  const next = clips.find(r => Math.abs(r.a - b) < 0.6);
  if (next) return { side: 'end', clip: [next.a, next.b] };
  const prev = clips.find(r => Math.abs(r.b - a) < 0.6);
  if (prev) return { side: 'start', clip: [prev.a, prev.b] };
  return null;
}
const inClip = (tr, seed) => seed && tr.pts.some(p => p[0] >= seed.clip[0] - 0.01 && p[0] <= seed.clip[1] + 0.01);

// Narration footage: blurs the same people as the clip next to it, following each of them from
// their face in that clip (their old points in this stretch are replaced)
async function fromClip() {
  if (!F || !F.seed || F.busy) return;
  const data = faces(F.f);
  const [ca, cb] = F.seed.clip;
  const people = data.tracks.filter(tr => inClip(tr, F.seed) && blurOn(data, tr.id, ca, cb));
  if (!people.length) return status('Nobody is blurred in the clip next to this part yet. Blur them there first (Blur faces on the clip), then click this again.');
  stopFlag = false;
  busy(true);
  let found = [];
  try {
    await detector();
    const len = Math.max(0.1, F.b - F.a);
    let done = 0;
    found = await followRange(F.f, people, F.a, F.b, step => { done += step; status(`Following ${people.length === 1 ? 'them' : 'these ' + people.length + ' people'} from the clip into this part… ${Math.min(99, Math.round(done / len * 100))}%`); }, F.seed);
    for (const tr of people) setBlur(data, tr, F.a, F.b, true);
    await X.save();
    const lost = found.filter(x => !x.found).map(x => x.tr.name || 'someone');
    status(lost.length ? `Done, but ${lost.join(', ')} couldn't be followed here: draw a box around their face.` : 'Done: the same people as in the clip are blurred here. Move the slider to check.');
  } catch (e) {
    status(e.message === 'Stopped' ? 'Stopped.' : 'Stopped: ' + e.message);
  } finally {
    try { await openSource(F.f, F.a, F.b); } catch (e) { /* the dialog may be closed */ }
    busy(false);
    if (F) { renderList(); show(+$('fdTime').value); }
  }
}

async function blurEverywhere() {
  const { f } = F;
  const data = faces(f);
  const people = data.tracks.filter(t => data.blur[t.id]);
  if (!people.length) return status('First tick "Blur" for the people you want hidden, then click this again.');
  const ranges = (X.footageRanges ? X.footageRanges(f) : []).map(r => [Math.max(0, r.a - 0.5), Math.min(f.duration || r.b + 0.5, r.b + 0.5)]);
  // only the stretches someone isn't followed through yet
  const todo = ranges.filter(([a, b]) => people.some(tr => !covers(tr, a, b)));
  if (!todo.length) {
    // they're followed everywhere already: blur them everywhere (clips where you took the blur off get it back)
    for (const tr of people) data.blur[tr.id] = true;
    await X.save();
    renderList(); show(+$('fdTime').value);
    return status('These people are now blurred in every part of the video that uses this file.');
  }
  stopFlag = false;
  busy(true);
  const total = todo.reduce((n, [a, b]) => n + (b - a), 0);
  let done = 0;
  try {
    await detector();
    for (const [a, b] of todo) {
      const sd = seedOf(f, a + 0.5, b - 0.5);
      await followRange(f, people.filter(tr => !covers(tr, a, b)), a, b, step => {
        done += step;
        status(`Blurring them in the other parts that use this file… ${Math.min(99, Math.round(done / total * 100))}%`);
      }, sd && people.some(tr => inClip(tr, sd)) ? sd : null);
      await X.save();
    }
    for (const tr of people) data.blur[tr.id] = true;
    await X.save();
    status(`Done: ${people.length === 1 ? 'this person is' : 'these people are'} now blurred in every part of the video that uses this file (${todo.length} other stretch${todo.length === 1 ? '' : 'es'}). Check them in the Final video preview.`);
  } catch (e) {
    status(e.message === 'Stopped' ? 'Stopped. What was done so far is saved.' : 'Stopped: ' + e.message);
  } finally {
    await X.save();
    try { await openSource(f, F.a, F.b); } catch (e) { /* the dialog may be closed */ }
    busy(false);
    renderList();
    if (F) show(+$('fdTime').value);
  }
}

// ---------- the dialog ----------
const faces = f => { if (!f.faces) f.faces = { tracks: [], blur: {} }; f.faces.blur = f.faces.blur || {}; return f.faces; };
// Who is blurred where. data.blur[id] is true (everywhere this person is followed) or a list of
// stretches of the file [[a, b], ...]: ticking "Blur" in a clip adds that clip, unticking takes
// only that clip away, so the other parts stay as they are.
const EVERY = 1e9;
function mergeRanges(list) {
  const s = list.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const r of s) { const l = out[out.length - 1]; if (l && r[0] <= l[1] + 0.05) l[1] = Math.max(l[1], r[1]); else out.push([r[0], r[1]]); }
  return out;
}
function blurOn(data, id, a, b) {
  const v = data.blur[id];
  if (v === true) return true;
  return Array.isArray(v) && v.some(([x, y]) => y > a + 0.01 && x < b - 0.01);
}
function setBlur(data, tr, a, b, on) {
  const v = data.blur[tr.id];
  if (on) {
    if (v === true) return;
    data.blur[tr.id] = mergeRanges([...(Array.isArray(v) ? v : []), [a, b]]);
    return;
  }
  if (!v) return;
  const left = [];
  for (const [x, y] of v === true ? [[0, EVERY]] : v) {
    if (y <= a || x >= b) { left.push([x, y]); continue; }
    if (x < a) left.push([x, a]);
    if (y > b) left.push([b, y]);
  }
  // still blurred somewhere this person is actually seen?
  if (tr.pts.some(p => left.some(([x, y]) => p[0] > x + 0.05 && p[0] < y - 0.05))) data.blur[tr.id] = mergeRanges(left);
  else delete data.blur[tr.id];
}

function cleanBlur(data) { const ids = new Set(data.tracks.map(t => t.id)); for (const k of Object.keys(data.blur)) if (!ids.has(k)) delete data.blur[k]; }
const status = t => { $('fdStatus').textContent = t; };
function busy(on) {
  F.busy = on;
  $('fdScan').disabled = on; $('fdAll').disabled = on; $('fdFromClip').disabled = on; $('fdStop').classList.toggle('hidden', !on); $('fdTime').disabled = on;
}

// How many people are blurred somewhere in a..b of the file
export function blurredIn(f, a, b) {
  if (!f || !f.faces || !f.faces.tracks) return 0;
  return f.faces.tracks.filter(t => f.faces.blur && blurOn(f.faces, t.id, a, b) && t.pts.some(p => p[0] >= a - 0.7 && p[0] <= b + 0.7)).length;
}

// Faces to blur for a file, in the shape the preview and export use
export function blurData(f) {
  if (!f || !f.faces || !f.faces.tracks) return null;
  const tracks = f.faces.tracks.filter(t => f.faces.blur && f.faces.blur[t.id]).map(t => ({ id: t.id, pts: t.pts, on: Array.isArray(f.faces.blur[t.id]) ? f.faces.blur[t.id] : null }));
  return tracks.length ? { tracks } : null;
}

// redraws the open face window after an undo or redo
export function refreshFaces() {
  if (!F) return;
  renderList();
  show(Number($('fdTime').value) || F.a).catch(() => {});
}

export async function openFaces(f, a, b) {
  if (!f || f.type !== 'video') return;
  const pad = 0; a = Math.max(0, a - pad); b = Math.min(f.duration || b, b + pad);
  F = { f, a, b, urls: [], offset: 0, src: null };
  try { F.seed = seedOf(f, a, b); } catch (e) { F.seed = null; }
  $('fdFromClip').classList.toggle('hidden', !F.seed);
  if (F.seed) $('fdFromClip').textContent = F.seed.side === 'end' ? 'Blur the same people as the clip after this' : 'Blur the same people as the clip before this';
  $('fdTitle').textContent = `Blur faces · ${f.path || f.name}`;
  $('fdTime').min = a; $('fdTime').max = b; $('fdTime').step = 0.1; $('fdTime').value = a;
  $('fdList').innerHTML = '';
  status('Opening the video…');
  $('faceDialog').showModal();
  busy(true);
  try {
    const note = await openSource(f, a, b);
    $('fdNote').textContent = note || '';
    busy(false);
    renderList();
    await show(a);
    status(faces(f).tracks.length ? 'Tick the faces to blur. Draw a box on the picture to add someone who was missed.' : 'Click "Find faces" to look for faces in this clip, or draw a box around a face on the picture.');
  } catch (e) { busy(false); status(e.message); }
}

function closeFaces() {
  stopFlag = true;
  const v = $('fdVideo'); v.removeAttribute('src'); v.load();
  if (F) F.urls.forEach(u => URL.revokeObjectURL(u));
  F = null;
  $('faceDialog').close();
  if (X.onFacesChanged) X.onFacesChanged();
}

const COLORS = ['#ffd84d', '#7fdcff', '#9be89b', '#ff9fcf', '#ffb26b', '#c7a6ff', '#ffffff'];
function drawFrame(src, t) {
  const out = $('fdCanvas'), ox = out.getContext('2d');
  out.width = src.width; out.height = src.height;
  ox.drawImage(src, 0, 0);
  if (!F) return;
  const data = faces(F.f);
  const rect = { x: 0, y: 0, w: out.width, h: out.height };
  CaseDraw.blurBoxes(ox, rect, CaseDraw.faceBoxesAt(blurData(F.f), t));
  data.tracks.forEach((tr, i) => {
    const bx = CaseDraw.faceBoxesAt({ tracks: [tr] }, t)[0];
    if (!bx) return;
    ox.strokeStyle = COLORS[i % COLORS.length]; ox.lineWidth = 3;
    ox.strokeRect(bx[0] * out.width, bx[1] * out.height, bx[2] * out.width, bx[3] * out.height);
    ox.fillStyle = ox.strokeStyle; ox.font = '600 22px Arial'; ox.fillText(String(i + 1), bx[0] * out.width, bx[1] * out.height - 6);
  });
  if (F.drag) { ox.strokeStyle = '#ff4d4d'; ox.lineWidth = 3; ox.setLineDash([8, 6]); const d = F.drag; ox.strokeRect(d.x, d.y, d.w, d.h); ox.setLineDash([]); }
  $('fdClock').textContent = X.fmtH(t);
}

async function show(t) {
  if (!F) return;
  const c = await grab(t);
  drawFrame(c, t);
}

function renderList() {
  if (!F) return;
  const data = faces(F.f);
  const here = tr => tr.pts.some(p => p[0] >= F.a - 0.01 && p[0] <= F.b + 0.01);
  // stretches of this part where a ticked person has no face found (so no blur)
  const holes = tr => {
    if (!blurOn(data, tr.id, F.a, F.b)) return [];
    const out = [];
    let at = F.a;
    for (let t = F.a; t <= F.b + 0.001; t += 0.5) {
      const on = CaseDraw.faceBoxesAt({ tracks: [{ pts: tr.pts }] }, t).length > 0;
      if (on) { if (t - at >= 1.5) out.push([at, t]); at = t + 0.5; }
    }
    if (F.b - at >= 1.5) out.push([at, F.b]);
    return out;
  };
  const order = data.tracks.map((tr, i) => ({ tr, i })).sort((x, y) => (here(y.tr) - here(x.tr)) || x.i - y.i);
  $('fdList').innerHTML = data.tracks.length ? order.map(({ tr, i }) => `<li data-id="${tr.id}" class="${here(tr) ? '' : 'fd-away'}">
      <img src="${tr.thumb || ''}" alt="" style="border-color:${COLORS[i % COLORS.length]}">
      <div><b>${i + 1}.</b> <input data-fd="name" value="${X.esc(tr.name || 'Person ' + (i + 1))}"><div class="muted small-text">${tr.manual ? 'drawn by you' : 'found automatically'} · ${X.fmtH(tr.pts[0][0])} to ${X.fmtH(tr.pts[tr.pts.length - 1][0])}</div>${here(tr) ? '' : '<div class="small-text fd-note">Not in this part yet: ticking Blur here looks for them in it</div>'}${here(tr) && holes(tr).length ? `<div class="small-text fd-note">Not blurred ${holes(tr).map(([x, y]) => X.fmtH(x) + ' to ' + X.fmtH(y)).join(', ')} (their face was lost there): drag the slider there and draw a box around their face</div>` : ''}</div>
      <label class="fd-blur" title="Blur this person in this clip (the other parts keep their own setting)"><input type="checkbox" data-fd="blur" ${blurOn(data, tr.id, F.a, F.b) ? 'checked' : ''}> Blur here</label>
      <button class="btn ghost small" data-fd="go" type="button" title="Show this face">Show</button>
      ${tr.pts.some(p => p[0] >= F.a - 0.01 && p[0] <= F.b + 0.01) && tr.pts.some(p => p[0] < F.a - 0.01 || p[0] > F.b + 0.01) ? '<button class="btn ghost small" data-fd="cut" type="button" title="The blur follows the wrong face in this clip: take this person out of this clip only (they stay blurred in the other parts). Then click Find faces and tick the right face.">Not in this clip</button>' : ''}
      <button class="btn ghost small" data-fd="del" type="button" title="Remove">✕</button>
    </li>`).join('') : '<li class="muted">No faces yet.</li>';
}

function wire() {
  $('fdClose').addEventListener('click', closeFaces);
  $('faceDialog').addEventListener('cancel', e => { e.preventDefault(); closeFaces(); });
  $('fdScan').addEventListener('click', scan);
  $('fdAll').addEventListener('click', blurEverywhere);
  $('fdFromClip').addEventListener('click', fromClip);
  $('fdStop').addEventListener('click', () => { stopFlag = true; });
  let showing = null;
  $('fdTime').addEventListener('input', () => {
    const t = +$('fdTime').value;
    $('fdClock').textContent = X.fmtH(t);
    if (showing) return;
    showing = show(t).finally(() => { showing = null; if (Math.abs(+$('fdTime').value - t) > 0.05) $('fdTime').dispatchEvent(new Event('input')); });
  });
  $('fdList').addEventListener('change', async e => {
    const li = e.target.closest('li[data-id]');
    if (!li || !F) return;
    const data = faces(F.f), tr = data.tracks.find(x => x.id === li.dataset.id);
    if (!tr) return;
    if (e.target.dataset.fd === 'name') { tr.name = e.target.value.trim() || tr.name; await X.save(); return; }
    if (e.target.dataset.fd !== 'blur') return;
    if (F.busy) { e.target.checked = !e.target.checked; return; }
    const on = e.target.checked;
    // someone found in another part (the clip next to this narration, say) has no face boxes here
    // yet: follow them into this part first, or the tick blurs nothing
    const seed = inClip(tr, F.seed) ? F.seed : null;
    if (on && (seed || !covers(tr, F.a, F.b))) {
      const name = tr.name || 'this person';
      stopFlag = false;
      busy(true);
      status(`Looking for ${name} in this part…`);
      let found = 0, failed = false;
      try {
        await detector();
        const len = Math.max(0.1, F.b - F.a);
        let done = 0;
        const r = await followRange(F.f, [tr], F.a, F.b, step => { done += step; status(`Looking for ${name} in this part… ${Math.min(99, Math.round(done / len * 100))}%`); }, seed);
        found = r[0] ? r[0].found : 0;
      } catch (err) {
        failed = true;
        status(err.message === 'Stopped' ? 'Stopped.' : 'Stopped: ' + err.message);
      } finally {
        try { await openSource(F.f, F.a, F.b); } catch (err) { /* the dialog may be closed */ }
        busy(false);
      }
      if (!F) return;
      if (failed) { /* the message above stays */ } else if (found) status(`${name} is blurred in this part. Move the slider to check, and draw a box if the blur slips off their face.`);
      else status(`${name} wasn't found in this part. Draw a box around their face on the picture to blur them here.`);
    }
    setBlur(data, tr, F.a, F.b, on);
    await X.save();
    renderList();
    show(+$('fdTime').value);
  });
  $('fdList').addEventListener('click', async e => {
    const b = e.target.closest('[data-fd]');
    const li = e.target.closest('li[data-id]');
    if (!b || !li || !F || F.busy) return;
    const data = faces(F.f), tr = data.tracks.find(x => x.id === li.dataset.id);
    if (!tr) return;
    if (b.dataset.fd === 'go') {
      const best = tr.pts[Math.floor(tr.pts.length / 2)][0];
      $('fdTime').value = Math.min(F.b, Math.max(F.a, best));
      show(+$('fdTime').value);
    } else if (b.dataset.fd === 'cut') {
      tr.pts = tr.pts.filter(p => p[0] < F.a - 0.01 || p[0] > F.b + 0.01);
      await X.save(); renderList(); show(+$('fdTime').value);
      status('Taken out of this clip. If their face is in this clip, click "Find faces" and tick it, or draw a box around it.');
    } else if (b.dataset.fd === 'del') {
      data.tracks = data.tracks.filter(x => x !== tr); cleanBlur(data);
      await X.save(); renderList(); show(+$('fdTime').value);
    }
  });
  // drawing a box around a face
  const canvas = $('fdCanvas');
  const pos = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height }; };
  canvas.addEventListener('pointerdown', e => {
    if (!F || F.busy) return;
    const p = pos(e);
    F.drag = { x0: p.x, y0: p.y, x: p.x, y: p.y, w: 0, h: 0 };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (!F || !F.drag) return;
    const p = pos(e), d = F.drag;
    d.x = Math.min(d.x0, p.x); d.y = Math.min(d.y0, p.y); d.w = Math.abs(p.x - d.x0); d.h = Math.abs(p.y - d.y0);
    drawFrame(cv, +$('fdTime').value);
  });
  canvas.addEventListener('pointerup', () => {
    if (!F || !F.drag) return;
    const d = F.drag; F.drag = null;
    if (d.w < 12 || d.h < 12) { drawFrame(cv, +$('fdTime').value); return; }
    follow([d.x / canvas.width, d.y / canvas.height, d.w / canvas.width, d.h / canvas.height], +$('fdTime').value);
  });
}
