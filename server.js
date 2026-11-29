// YouTube downloader: serves the web UI and runs yt-dlp (+ ffmpeg) jobs.
// Local:  node server.js  then open http://localhost:3000
//         (binds to 127.0.0.1 only, no password needed)
// Hosted: set APP_PASSWORD (required when HOST is not 127.0.0.1) and
//         optionally YTDLP_PROXY to route yt-dlp through a proxy.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const YTDLP_PROXY = process.env.YTDLP_PROXY || '';   // e.g. http://user:pass@host:port or socks5://host:port
const IS_LOCAL = HOST === '127.0.0.1' || HOST === 'localhost';
const PUBLIC_DIR = path.join(__dirname, 'public');
const JOBS_ROOT = path.join(os.tmpdir(), 'ytdl-jobs');
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 2;
const JOB_TIMEOUT_MS = 30 * 60 * 1000;
const INFO_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_ITEMS = 200;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BATCH = 25;                                  // links per batch analyze
const CLEANUP_AFTER_MS = (Number(process.env.CLEANUP_AFTER_MINUTES) || 60) * 60 * 1000;
const MAX_QUEUE = Number(process.env.MAX_QUEUE) || 100; // waiting + running jobs
const AUTO_UPDATE = process.env.YTDLP_AUTO_UPDATE !== '0';
const UPDATE_EVERY_MS = (Number(process.env.YTDLP_UPDATE_HOURS) || 12) * 60 * 60 * 1000;
// Behind a host proxy (e.g. Render) the real client IP is the last X-Forwarded-For entry.
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY === '1' : !IS_LOCAL;
const LIMITS = {
  download: { max: 30, windowMs: 10 * 60 * 1000 },   // job creations per IP
  info: { max: 60, windowMs: 10 * 60 * 1000 },       // link lookups per IP (each batch link counts)
  authFail: { max: 10, windowMs: 15 * 60 * 1000 },   // wrong passwords per IP
};

// Uses the yt-dlp executable if YTDLP is set, otherwise `python -m yt_dlp`.
const YTDLP_CMD = process.env.YTDLP || process.env.PYTHON || 'python';
const YTDLP_PREFIX = process.env.YTDLP ? [] : ['-m', 'yt_dlp'];

// Adds the proxy flag (if configured) to every yt-dlp call.
function ytdlpArgs(args) {
  return YTDLP_PROXY ? ['--proxy', YTDLP_PROXY, ...args] : args;
}

// ---------- rate limiting ----------

const hits = new Map(); // "bucket:ip" -> timestamps (ms)

function recentHits(key, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  hits.set(key, arr);
  return arr;
}

// Records `n` hits in a bucket. Returns 0 if allowed, otherwise seconds to wait.
function takeHits(bucket, ip, n = 1) {
  const { max, windowMs } = LIMITS[bucket];
  const arr = recentHits(`${bucket}:${ip}`, windowMs);
  if (arr.length + n > max) return Math.max(1, Math.ceil((arr[0] + windowMs - Date.now()) / 1000));
  const now = Date.now();
  for (let i = 0; i < n; i++) arr.push(now);
  return 0;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (last) return last;
  }
  return req.socket.remoteAddress || 'unknown';
}

function tooMany(res, seconds, message = 'Too many requests. Please wait a bit and try again.') {
  res.setHeader('Retry-After', String(seconds));
  return sendJson(res, 429, { error: message, retryAfter: seconds });
}

// Forget IPs that have been quiet for a while so the map can't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, arr] of hits) {
    if (!arr.length || now - arr[arr.length - 1] > 60 * 60 * 1000) hits.delete(key);
  }
}, 10 * 60 * 1000).unref();

// ---------- yt-dlp auto-update ----------

// Upgrades yt-dlp in place. Skipped while downloads are running so files aren't swapped mid-job.
function updateYtDlp() {
  if (running > 0) return console.log('yt-dlp update skipped: downloads in progress.');
  const cmd = process.env.YTDLP || YTDLP_CMD;
  const args = process.env.YTDLP
    ? ['-U']
    : ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '-U', 'yt-dlp'];
  const child = spawn(cmd, args, { windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const timer = setTimeout(() => child.kill(), 3 * 60 * 1000);
  child.on('error', (err) => { clearTimeout(timer); console.warn('yt-dlp update skipped:', err.message); });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (code === 0) console.log('yt-dlp update check finished.');
    else console.warn(`yt-dlp update failed (code ${code}): ${lastLine(out)}`);
  });
}

// Runs async work over a list with at most `limit` tasks at once.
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

const ALLOWED_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be',
]);
// Only accept requests addressed to this server (blocks DNS-rebinding attacks).
const ALLOWED_SERVER_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const jobs = new Map();          // id -> job
const queue = [];                // ids waiting to start
let running = 0;
const sseClients = new Set();
let dirty = true;

// ---------- helpers ----------

function isYouTubeUrl(raw) {
  try {
    const u = new URL(raw);
    return (u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > MAX_BODY_BYTES) {
        reject(new Error('Request too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); }
      catch { reject(new Error('Invalid request body.')); }
    });
    req.on('error', reject);
  });
}

function lastLine(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].replace(/^ERROR:\s*/, '') : '';
}

function clampHeight(value) {
  const h = Number(value);
  return Number.isFinite(h) && h >= 144 && h <= 4320 ? Math.round(h) : 720;
}

// "90", "1:30", "1:02:03" -> seconds. Returns null if invalid.
function parseTime(str) {
  const parts = String(str).trim().split(':');
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

// Turns optional start/end strings into a yt-dlp --download-sections value.
function buildSection(start, end) {
  if (!start && !end) return { section: null };
  const s = start ? parseTime(start) : 0;
  const e = end ? parseTime(end) : null;
  if (s === null || (end && e === null)) return { error: 'Use times like 90, 1:30 or 1:02:03.' };
  if (e !== null && e <= s) return { error: 'The clip end must be after its start.' };
  return { section: `*${s}-${e === null ? 'inf' : e}` };
}

// Runs yt-dlp and returns stdout (used for metadata lookups).
function runYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP_CMD, [...YTDLP_PREFIX, ...ytdlpArgs(args)], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT'
        ? 'Python/yt-dlp not found. Install with: python -m pip install -U yt-dlp'
        : err.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(lastLine(stderr) || `yt-dlp exited with code ${code}`));
    });
  });
}

// ---------- metadata ----------

function qualityOptions(formats) {
  const audioSizes = formats
    .filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none')
    .map((f) => f.filesize || f.filesize_approx || 0);
  const bestAudio = Math.max(0, ...audioSizes);

  // Keep the highest-bitrate format for each resolution.
  const byHeight = new Map();
  for (const f of formats) {
    if (!f.height || f.vcodec === 'none') continue;
    const score = f.tbr || 0;
    const cur = byHeight.get(f.height);
    if (!cur || score > cur.score) {
      byHeight.set(f.height, {
        height: f.height,
        fps: Math.round(f.fps || 0),
        score,
        videoSize: f.filesize || f.filesize_approx || 0,
      });
    }
  }
  return [...byHeight.values()]
    .sort((a, b) => b.height - a.height)
    .map((o) => ({
      height: o.height,
      fps: o.fps,
      label: `${o.height}p${o.fps > 30 ? o.fps : ''}`,
      size: o.videoSize ? o.videoSize + bestAudio : 0, // approximate
    }));
}

async function getInfo(target, playlist) {
  const args = playlist
    ? ['-J', '--flat-playlist', '--yes-playlist', '--playlist-end', String(MAX_ITEMS), '--no-warnings', target]
    : ['-J', '--no-playlist', '--no-warnings', target];
  const info = JSON.parse(await runYtDlp(args, INFO_TIMEOUT_MS));

  if (info._type === 'playlist' || Array.isArray(info.entries)) {
    const items = (info.entries || [])
      .filter((e) => e && /^[\w-]{6,20}$/.test(e.id || ''))
      .map((e) => ({
        id: e.id,
        title: e.title || e.id,
        duration: e.duration || 0,
        url: `https://www.youtube.com/watch?v=${e.id}`,
        thumbnail: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
      }));
    return {
      type: 'playlist',
      title: info.title || 'Playlist',
      uploader: info.uploader || info.channel || '',
      count: items.length,
      items,
    };
  }

  return {
    type: 'video',
    url: target,
    id: info.id,
    title: info.title,
    uploader: info.uploader || info.channel || '',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || '',
    qualities: qualityOptions(info.formats || []),
  };
}

// ---------- jobs ----------

function publicJob(j) {
  return {
    id: j.id,
    url: j.url,
    title: j.title,
    kind: j.kind,
    quality: j.quality,
    section: j.section,
    state: j.state,          // queued | downloading | done | error | cancelled
    percent: j.percent,
    speed: j.speed,
    eta: j.eta,
    phase: j.phase,
    error: j.error,
    fileName: j.fileName,
    size: j.size,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt || null,
    expiresAt: j.finishedAt ? j.finishedAt + CLEANUP_AFTER_MS : null,
  };
}

function snapshot() {
  return [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt).map(publicJob);
}

function createJob({ url, title, kind, height, section }) {
  const id = crypto.randomUUID();
  const job = {
    id,
    url,
    title: title || url,
    kind,
    quality: kind === 'audio' ? 'MP3' : `${height}p`,
    height,
    section,
    state: 'queued',
    percent: 0,
    speed: '',
    eta: '',
    phase: 'Waiting in queue',
    error: '',
    fileName: '',
    filePath: '',
    size: 0,
    dir: path.join(JOBS_ROOT, id),
    child: null,
    cancelled: false,
    streams: 0,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  queue.push(id);
  dirty = true;
  pump();
  return job;
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = jobs.get(queue.shift());
    if (job && job.state === 'queued') startJob(job);
  }
}

function buildArgs(job) {
  const common = [
    '--no-playlist', '--no-warnings', '--newline', '--restrict-filenames',
    '-P', job.dir, '-o', '%(title).150B [%(id)s].%(ext)s',
  ];
  if (job.section) common.push('--download-sections', job.section, '--force-keyframes-at-cuts');

  if (job.kind === 'audio') {
    return [...common, '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0', job.url];
  }
  const h = job.height;
  const format = `bv*[height<=${h}][ext=mp4]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]`;
  return [...common, '-f', format, '--merge-output-format', 'mp4', job.url];
}

// Reads a stream line by line (yt-dlp uses \r or \n for progress updates).
function pipeLines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split(/[\r\n]+/);
    buf = parts.pop();
    for (const p of parts) if (p.trim()) onLine(p.trim());
  });
  stream.on('end', () => { if (buf.trim()) onLine(buf.trim()); });
}

function parseLine(job, line) {
  if (line.startsWith('[download] Destination:')) {
    job.streams++;
    job.phase = job.kind === 'video' ? (job.streams === 1 ? 'Downloading video' : 'Downloading audio') : 'Downloading audio';
    dirty = true;
    return;
  }

  const m = line.match(/^\[download\]\s+([\d.]+)%/);
  if (m) {
    const pct = Number(m[1]);
    const speed = line.match(/\sat\s+(.+?)\s+ETA/);
    const eta = line.match(/ETA\s+(\S+)/);
    job.speed = speed ? speed[1].trim() : '';
    job.eta = eta ? eta[1] : '';
    // Video is usually two streams (video + audio) merged afterwards.
    const streams = Math.max(1, job.streams);
    const total = Math.max(job.kind === 'video' ? 2 : 1, streams);
    job.percent = Math.min(99, Math.floor(((streams - 1 + pct / 100) / total) * 100));
    dirty = true;
    return;
  }

  const step = line.match(/^\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|ffmpeg|ModifyChapters|FixupM3u8)\]/);
  if (step) {
    job.speed = '';
    job.eta = '';
    job.phase = step[1] === 'Merger' ? 'Merging video and audio'
      : step[1] === 'ExtractAudio' ? 'Converting to MP3'
      : 'Processing';
    dirty = true;
  }
}

function findOutputFile(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
    .map((f) => ({ name: f, full: path.join(dir, f), size: fs.statSync(path.join(dir, f)).size }))
    .sort((a, b) => b.size - a.size);
  return files[0] || null;
}

function removeDir(job) {
  fs.rm(job.dir, { recursive: true, force: true }, () => {});
}

function startJob(job) {
  running++;
  job.state = 'downloading';
  job.phase = 'Starting';
  dirty = true;
  fs.mkdirSync(job.dir, { recursive: true });

  const child = spawn(YTDLP_CMD, [...YTDLP_PREFIX, ...ytdlpArgs(buildArgs(job))], { windowsHide: true });
  job.child = child;
  const errTail = [];
  let settled = false;
  const killTimer = setTimeout(() => child.kill(), JOB_TIMEOUT_MS);

  // Runs exactly once, whichever of 'error' / 'close' fires first.
  const settle = (fn) => {
    if (settled) return;
    settled = true;
    clearTimeout(killTimer);
    job.child = null;
    running--;
    job.finishedAt = Date.now();
    fn();
    pump();
    dirty = true;
  };

  pipeLines(child.stdout, (line) => parseLine(job, line));
  pipeLines(child.stderr, (line) => {
    errTail.push(line);
    if (errTail.length > 20) errTail.shift();
  });

  child.on('error', (err) => settle(() => {
    failJob(job, err.code === 'ENOENT' ? 'Python/yt-dlp not found.' : err.message);
  }));

  child.on('close', (code) => settle(() => {
    if (job.cancelled) {
      job.state = 'cancelled';
      job.phase = '';
      removeDir(job);
    } else if (code === 0) {
      completeJob(job);
    } else {
      const reason = lastErrorLine(errTail) || (code === null ? 'Timed out' : `yt-dlp exited with code ${code}`);
      failJob(job, reason);
    }
  }));
}

function lastErrorLine(lines) {
  const err = [...lines].reverse().find((l) => l.startsWith('ERROR:'));
  return err ? err.replace(/^ERROR:\s*/, '') : lines[lines.length - 1] || '';
}

function completeJob(job) {
  const file = findOutputFile(job.dir);
  if (!file) return failJob(job, 'Finished, but no output file was found.');
  Object.assign(job, {
    state: 'done', percent: 100, phase: 'Ready', speed: '', eta: '',
    fileName: file.name, filePath: file.full, size: file.size,
  });
}

function failJob(job, message) {
  job.state = 'error';
  job.error = message || 'Download failed';
  job.phase = '';
  job.speed = '';
  job.eta = '';
  removeDir(job);
}

function cancelJob(job) {
  if (job.state === 'queued') {
    job.state = 'cancelled';
    job.phase = '';
    job.finishedAt = Date.now();
    queue.splice(queue.indexOf(job.id), 1);
  } else if (job.state === 'downloading' && job.child) {
    job.cancelled = true;
    job.phase = 'Cancelling';
    job.child.kill();
  }
  dirty = true;
}

// Push job list to all open event streams, at most every 400 ms.
setInterval(() => {
  if (!dirty || sseClients.size === 0) return;
  dirty = false;
  const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of sseClients) res.write(payload);
}, 400);

// ---------- routes ----------

function handleEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
}

async function handleInfo(req, res, url) {
  const target = url.searchParams.get('url') || '';
  if (!isYouTubeUrl(target)) return sendJson(res, 400, { error: 'Please paste a valid YouTube link.' });
  const wait = takeHits('info', clientIp(req));
  if (wait) return tooMany(res, wait);
  const playlist = url.searchParams.get('playlist') === '1';
  try {
    sendJson(res, 200, await getInfo(target, playlist));
  } catch (err) {
    sendJson(res, 422, { error: err.message });
  }
}

// Analyzes many links at once (video info only, no playlists), a few at a time.
async function handleBatch(req, res) {
  let body;
  try { body = await readJson(req); }
  catch (err) { return sendJson(res, 400, { error: err.message }); }

  const urls = [...new Set((Array.isArray(body.urls) ? body.urls : []).map((u) => String(u).trim()).filter(Boolean))];
  if (urls.length === 0) return sendJson(res, 400, { error: 'Paste at least one link.' });
  if (urls.length > MAX_BATCH) return sendJson(res, 400, { error: `Too many links (max ${MAX_BATCH} at once).` });

  const wait = takeHits('info', clientIp(req), urls.length);
  if (wait) return tooMany(res, wait);

  const results = await mapLimit(urls, 3, async (url) => {
    if (!isYouTubeUrl(url)) return { url, ok: false, error: 'Not a valid YouTube link.' };
    try {
      const info = await getInfo(url, false);
      return { url, ok: true, title: info.title, uploader: info.uploader, duration: info.duration, thumbnail: info.thumbnail, qualities: info.qualities };
    } catch (err) {
      return { url, ok: false, error: err.message };
    }
  });
  sendJson(res, 200, { results });
}

async function handleCreate(req, res) {
  let body;
  try { body = await readJson(req); }
  catch (err) { return sendJson(res, 400, { error: err.message }); }

  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) return sendJson(res, 400, { error: 'Select at least one video.' });
  if (items.length > MAX_ITEMS) return sendJson(res, 400, { error: `Too many items (max ${MAX_ITEMS}).` });
  if (items.some((it) => !it || !isYouTubeUrl(String(it.url || '')))) {
    return sendJson(res, 400, { error: 'One of the links is not a valid YouTube link.' });
  }
  if (queue.length + running + items.length > MAX_QUEUE) {
    return sendJson(res, 503, { error: `The queue is full (max ${MAX_QUEUE} jobs). Try again when some finish.` });
  }

  const wait = takeHits('download', clientIp(req), items.length);
  if (wait) return tooMany(res, wait, 'Download limit reached. Please wait before adding more.');

  const sec = buildSection(String(body.start || '').trim(), String(body.end || '').trim());
  if (sec.error) return sendJson(res, 400, { error: sec.error });

  const kind = body.kind === 'audio' ? 'audio' : 'video';
  const height = clampHeight(body.height);
  const created = items.map((it) => createJob({
    url: String(it.url),
    title: String(it.title || '').slice(0, 300),
    kind,
    height,
    section: sec.section,
  }));
  sendJson(res, 201, { jobs: created.map(publicJob) });
}

function handleFile(res, job) {
  if (!job || job.state !== 'done' || !fs.existsSync(job.filePath)) {
    return sendJson(res, 404, { error: 'File not available.' });
  }
  const ext = path.extname(job.fileName).toLowerCase();
  res.writeHead(200, {
    'Content-Type': ext === '.mp3' ? 'audio/mpeg' : 'video/mp4',
    'Content-Length': job.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(job.fileName)}`,
  });
  fs.createReadStream(job.filePath).pipe(res);
}

function handleDelete(res, job) {
  if (job.state === 'queued' || job.state === 'downloading') cancelJob(job);
  if (job.state === 'downloading') return sendJson(res, 409, { error: 'Cancel the download first.' });
  jobs.delete(job.id);
  removeDir(job);
  dirty = true;
  sendJson(res, 200, { ok: true });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('Not found');
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

// Constant-time check of HTTP Basic auth (any username, password = APP_PASSWORD).
function isAuthorized(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const pass = decoded.slice(decoded.indexOf(':') + 1);
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  // Unauthenticated liveness check for the hosting platform (returns no data).
  if (req.method === 'GET' && req.url === '/healthz') return res.writeHead(200).end('ok');

  if (APP_PASSWORD) {
    const ip = clientIp(req);
    const failKey = `authFail:${ip}`;
    if (recentHits(failKey, LIMITS.authFail.windowMs).length >= LIMITS.authFail.max) {
      res.setHeader('Retry-After', String(Math.ceil(LIMITS.authFail.windowMs / 1000)));
      return res.writeHead(429).end('Too many failed attempts. Try again in 15 minutes.');
    }
    if (!isAuthorized(req)) {
      // Only a wrong password counts as a failure; the first visit has no credentials yet.
      if (req.headers.authorization) recentHits(failKey, LIMITS.authFail.windowMs).push(Date.now());
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="YouTube downloader"' });
      return res.end('Password required.');
    }
  } else if (!ALLOWED_SERVER_HOSTS.has(req.headers.host || '')) {
    // Host check only applies to the local, password-free mode (DNS-rebinding protection).
    return sendJson(res, 403, { error: 'Forbidden host.' });
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/api/info') return await handleInfo(req, res, url);
    if (req.method === 'GET' && p === '/api/events') return handleEvents(req, res);
    if (req.method === 'POST' && p === '/api/jobs') return await handleCreate(req, res);
    if (req.method === 'POST' && p === '/api/batch') return await handleBatch(req, res);

    const m = p.match(/^\/api\/jobs\/([\w-]+)(\/file|\/cancel)?$/);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) return sendJson(res, 404, { error: 'Job not found.' });
      if (req.method === 'GET' && m[2] === '/file') return handleFile(res, job);
      if (req.method === 'POST' && m[2] === '/cancel') { cancelJob(job); return sendJson(res, 200, { ok: true }); }
      if (req.method === 'DELETE' && !m[2]) return handleDelete(res, job);
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }

    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(res, p);
    return sendJson(res, 404, { error: 'Not found.' });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

if (!IS_LOCAL && !APP_PASSWORD) {
  console.error('Refusing to listen on a public address without APP_PASSWORD set.');
  process.exit(1);
}

// Deletes finished downloads (and their files) once they're older than CLEANUP_AFTER_MS.
function expireOldJobs() {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (job.state === 'queued' || job.state === 'downloading') continue;
    if (now - (job.finishedAt || job.createdAt) > CLEANUP_AFTER_MS) {
      removeDir(job);
      jobs.delete(job.id);
      dirty = true;
    }
  }
}
setInterval(expireOldJobs, 5 * 60 * 1000).unref();

// Start from a clean temp folder: nothing from a previous run is still in the job list.
fs.rmSync(JOBS_ROOT, { recursive: true, force: true });
fs.mkdirSync(JOBS_ROOT, { recursive: true });

if (AUTO_UPDATE) {
  setTimeout(updateYtDlp, 10 * 1000).unref();
  setInterval(updateYtDlp, UPDATE_EVERY_MS).unref();
}

server.listen(PORT, HOST, () => {
  console.log(`YouTube downloader running on ${HOST}:${PORT}${APP_PASSWORD ? ' (password protected)' : ''}`);
});
