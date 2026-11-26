// Case Lab server
// Light work only: login, talking to Gemini / Pixabay / Wikimedia, and passing
// stock footage through to the browser. All heavy video work happens in the browser.

const path = require('path');
const fs = require('fs');
const express = require('express');

// Load a local .env file if there is one (Render uses its Environment tab instead)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const auth = require('./api/auth');
const broll = require('./api/broll');
const cloud = require('./api/cloud');
const usage = require('./api/usage');
const captions = require('./api/captions');
const footage = require('./api/footage');
const social = require('./api/social');
usage.setDb(cloud.db);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20mb' }));

// Browser libraries served from node_modules (no CDN needed)
app.get('/vendor/cfb.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/cfb/dist/cfb.min.js')));
app.get('/vendor/mammoth.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/mammoth/mammoth.browser.min.js')));
app.get('/vendor/mp4box.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/mp4box/dist/mp4box.all.min.js')));
app.get('/vendor/pdf-lib.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/pdf-lib/dist/pdf-lib.min.js')));
app.get('/vendor/mp4-muxer.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/mp4-muxer/build/mp4-muxer.js')));
// In-browser converter for formats Chrome can't play (WMV, AVI, MPG...); cached by the browser
app.use('/vendor/ffmpeg', express.static(path.join(__dirname, 'node_modules/@ffmpeg/ffmpeg/dist/esm'), { maxAge: '30d' }));
app.use('/vendor/ffmpeg-core', express.static(path.join(__dirname, 'node_modules/@ffmpeg/core/dist/esm'), { maxAge: '30d' }));
app.use('/vendor/ort', express.static(path.join(__dirname, 'node_modules/onnxruntime-web/dist'), { maxAge: '30d' }));

app.use('/api', auth.router);
app.use('/api', auth.requireLogin, broll.router);
app.use('/api', auth.requireLogin, cloud.router);
app.use('/api', auth.requireLogin, usage.router);
app.use('/api', auth.requireLogin, captions.router);
app.use('/api', auth.requireLogin, footage.router);
app.use('/api', auth.requireLogin, social.router);

// The app's own code is always fetched fresh (it's small). Reading it from Chrome's disk cache can
// fail when the computer is low on space ("ERR_CACHE_READ_FAILURE"), which left the page blank.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, file) => { if (/\.(js|css|html)$/.test(file) && !/[\\/]vendor[\\/]/.test(file)) res.setHeader('Cache-Control', 'no-store'); },
}));
app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Case Lab running on http://localhost:${PORT}`);
  const missing = ['APP_PASSWORD', 'GEMINI_API_KEY', 'PIXABAY_API_KEY'].filter(k => !process.env[k]);
  if (missing.length) console.log('Missing settings: ' + missing.join(', '));
});
