// Express app: pages, JSON API, file downloads and live updates.
const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const auth = require('./auth');
const limits = require('./rateLimit');
const { history, users } = require('./db');
const ytdlp = require('./ytdlp');
const jobs = require('./jobs');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.TRUST_PROXY ? 1 : false);
app.use(express.json({ limit: '1mb' }));

// Local mode only answers to localhost names (blocks DNS-rebinding attacks).
const LOCAL_HOSTS = new Set([`localhost:${config.PORT}`, `127.0.0.1:${config.PORT}`]);
app.use((req, res, next) => {
  if (config.IS_LOCAL && !LOCAL_HOSTS.has(req.headers.host || '')) {
    return res.status(403).json({ error: 'Forbidden host.' });
  }
  next();
});

// Unauthenticated liveness check for the hosting platform.
app.get(['/healthz', '/api/health'], (req, res) => res.json({ ok: true }));

// ----- static files and pages -----

app.use(express.static(config.PUBLIC_DIR, { index: false, redirect: false }));
app.get('/login', (req, res) => {
  if (auth.currentUser(req)) return res.redirect('/');
  res.sendFile(path.join(config.PUBLIC_DIR, 'login.html'));
});
app.get('/', auth.requireUser, (req, res) => {
  res.sendFile(path.join(config.PUBLIC_DIR, 'index.html'));
});

// ----- auth API -----

app.get('/api/auth/status', (req, res) => {
  const user = auth.currentUser(req);
  res.json({
    user: user ? { id: user.id, username: user.username } : null,
    hasUsers: users.count() > 0,
    signupOpen: auth.signupOpen(),
  });
});

app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip;
  if (limits.isBlocked('authFail', ip)) {
    res.setHeader('Retry-After', String(Math.ceil(config.LIMITS.authFail.windowMs / 1000)));
    return res.status(429).json({ error: 'Too many failed sign-ins. Try again in 15 minutes.' });
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const row = username ? users.byName(username) : null;
  const ok = row && password && await auth.verifyPassword(password, row.password_hash);
  if (!ok) {
    limits.record('authFail', ip);
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  auth.startSession(res, row.id);
  res.json({ user: { id: row.id, username: row.username } });
});

app.post('/api/auth/signup', async (req, res) => {
  if (!auth.signupOpen()) return res.status(403).json({ error: 'Sign-up is closed. Ask the owner for an account.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!/^[\w.-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Usernames are 3–32 letters, numbers, dots, dashes or underscores.' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Use at least 8 characters for the password.' });
  if (users.byName(username)) return res.status(409).json({ error: 'That username is taken.' });
  const id = users.create(username, await auth.hashPassword(password));
  auth.startSession(res, Number(id));
  res.status(201).json({ user: { id: Number(id), username } });
});

app.post('/api/auth/logout', (req, res) => {
  auth.endSession(req, res);
  res.json({ ok: true });
});

// Everything below needs a signed-in user.
const api = express.Router();
api.use(auth.requireUser);

// ----- link lookups -----

api.get('/info', async (req, res) => {
  const target = String(req.query.url || '');
  if (!ytdlp.isYouTubeUrl(target)) return res.status(400).json({ error: 'Please paste a valid YouTube link.' });
  const wait = limits.take('info', req.ip);
  if (wait) return tooMany(res, wait);
  try {
    res.json(await ytdlp.getInfo(target, req.query.playlist === '1'));
  } catch (err) {
    res.status(422).json({ error: err.message });
  }
});

// Analyzes many links at once (videos only), three at a time.
api.post('/batch', async (req, res) => {
  const urls = [...new Set((Array.isArray(req.body?.urls) ? req.body.urls : [])
    .map((u) => String(u).trim()).filter(Boolean))];
  if (urls.length === 0) return res.status(400).json({ error: 'Paste at least one link.' });
  if (urls.length > config.MAX_BATCH) {
    return res.status(400).json({ error: `Too many links (max ${config.MAX_BATCH} at once).` });
  }
  const wait = limits.take('info', req.ip, urls.length);
  if (wait) return tooMany(res, wait);

  const results = await mapLimit(urls, 3, async (url) => {
    if (!ytdlp.isYouTubeUrl(url)) return { url, ok: false, error: 'Not a valid YouTube link.' };
    try {
      const info = await ytdlp.getInfo(url, false);
      return {
        url, ok: true, title: info.title, uploader: info.uploader, duration: info.duration,
        thumbnail: info.thumbnail, qualities: info.qualities,
      };
    } catch (err) {
      return { url, ok: false, error: err.message };
    }
  });
  res.json({ results });
});

// ----- download jobs -----

api.get('/jobs', (req, res) => res.json({ jobs: jobs.snapshotFor(req.user.id) }));

api.post('/jobs', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (items.length === 0) return res.status(400).json({ error: 'Select at least one video.' });
  if (items.length > config.MAX_ITEMS) return res.status(400).json({ error: `Too many items (max ${config.MAX_ITEMS}).` });
  if (items.some((it) => !it || !ytdlp.isYouTubeUrl(String(it.url || '')))) {
    return res.status(400).json({ error: 'One of the links is not a valid YouTube link.' });
  }
  if (jobs.activeCount() + items.length > config.MAX_QUEUE) {
    return res.status(503).json({ error: `The queue is full (max ${config.MAX_QUEUE} jobs). Try again when some finish.` });
  }
  const wait = limits.take('download', req.ip, items.length);
  if (wait) return tooMany(res, wait, 'Download limit reached. Please wait before adding more.');

  const kind = req.body.kind === 'audio' ? 'audio' : 'video';
  const height = jobs.clampHeight(req.body.height);
  const sec = jobs.buildSection(String(req.body.start || '').trim(), String(req.body.end || '').trim());
  if (sec.error) return res.status(400).json({ error: sec.error });
  const start = String(req.body.start || '').trim();
  const end = String(req.body.end || '').trim();

  const created = items.map((it) => {
    const title = String(it.title || '').slice(0, 300) || String(it.url);
    const job = jobs.createJob({
      userId: req.user.id, url: String(it.url), title, kind, height, section: sec.section,
    });
    history.add({
      id: job.id, userId: req.user.id, url: job.url, title, thumbnail: String(it.thumbnail || '').slice(0, 500),
      kind, height: kind === 'audio' ? 0 : height, start, end,
    });
    return job;
  });
  res.status(201).json({ jobs: created.map((j) => jobs.snapshotFor(req.user.id).find((p) => p.id === j.id)) });
});

api.get('/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const remove = jobs.addClient(res, req.user.id);
  req.on('close', remove);
});

api.get('/jobs/:id/file', (req, res) => {
  const job = jobs.getJob(req.params.id, req.user.id);
  if (!job || job.state !== 'done' || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'File not available. It may have expired. Use Re-download in History.' });
  }
  const ext = path.extname(job.fileName).toLowerCase();
  res.writeHead(200, {
    'Content-Type': ext === '.mp3' ? 'audio/mpeg' : 'video/mp4',
    'Content-Length': job.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.fileName)}`,
  });
  fs.createReadStream(job.filePath).pipe(res);
});

api.post('/jobs/:id/cancel', (req, res) => {
  const job = jobs.getJob(req.params.id, req.user.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  jobs.cancelJob(job);
  res.json({ ok: true });
});

api.delete('/jobs/:id', (req, res) => {
  const job = jobs.getJob(req.params.id, req.user.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (job.state === 'queued' || job.state === 'downloading') jobs.cancelJob(job);
  if (job.state === 'downloading') return res.status(409).json({ error: 'Cancel the download first.' });
  jobs.jobs.delete(job.id);
  jobs.removeDir(job);
  jobs.markDirty();
  res.json({ ok: true });
});

// ----- history (saved per account in the database) -----

api.get('/history', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const rows = history.list(req.user.id)
    .filter((h) => !q || h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q))
    .map(toHistoryDto);
  res.json({ history: rows });
});

api.delete('/history/:id', (req, res) => {
  history.remove(req.params.id, req.user.id);
  res.json({ ok: true });
});

api.delete('/history', (req, res) => {
  history.clear(req.user.id);
  res.json({ ok: true });
});

// Queues a fresh download with the settings from an earlier history entry.
api.post('/history/:id/redownload', (req, res) => {
  const h = history.get(req.params.id, req.user.id);
  if (!h) return res.status(404).json({ error: 'History entry not found.' });
  if (jobs.activeCount() + 1 > config.MAX_QUEUE) {
    return res.status(503).json({ error: 'The queue is full. Try again when some finish.' });
  }
  const wait = limits.take('download', req.ip);
  if (wait) return tooMany(res, wait, 'Download limit reached. Please wait before adding more.');

  const job = jobs.createJob({
    userId: req.user.id, url: h.url, title: h.title, kind: h.kind,
    height: h.kind === 'audio' ? 720 : h.height,
    section: jobs.buildSection(h.start_at, h.end_at).section,
  });
  history.add({
    id: job.id, userId: req.user.id, url: h.url, title: h.title, thumbnail: h.thumbnail,
    kind: h.kind, height: h.height, start: h.start_at, end: h.end_at,
  });
  res.status(201).json({ job: jobs.snapshotFor(req.user.id).find((p) => p.id === job.id) });
});

app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong.' : err.message });
});

// ----- helpers -----

function toHistoryDto(h) {
  return {
    id: h.id, jobId: h.id, url: h.url, title: h.title, thumbnail: h.thumbnail,
    kind: h.kind, height: h.height, start: h.start_at, end: h.end_at, addedAt: h.created_at,
  };
}

function tooMany(res, seconds, message = 'Too many requests. Please wait a bit and try again.') {
  res.setHeader('Retry-After', String(seconds));
  return res.status(429).json({ error: message, retryAfter: seconds });
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const idx = next++;
      out[idx] = await fn(list[idx]);
    }
  }));
  return out;
}

module.exports = app;
