// Download queue: runs yt-dlp jobs, tracks progress, and cleans up finished files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { spawnYtDlp, lastLine } = require('./ytdlp');

const jobs = new Map();   // id -> job (in memory; history is stored in the database)
const queue = [];         // ids waiting to start
let running = 0;
const clients = new Set(); // { res, userId } for open event streams
let dirty = true;

// ----- helpers -----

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

function lastErrorLine(lines) {
  const err = [...lines].reverse().find((l) => l.startsWith('ERROR:'));
  return err ? err.replace(/^ERROR:\s*/, '') : lines[lines.length - 1] || '';
}

// ----- queue -----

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
    expiresAt: j.finishedAt ? j.finishedAt + config.CLEANUP_AFTER_MS : null,
  };
}

function snapshotFor(userId) {
  return [...jobs.values()]
    .filter((j) => j.userId === userId)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(publicJob);
}

function getJob(id, userId) {
  const job = jobs.get(id);
  return job && job.userId === userId ? job : null;
}

function activeCount() {
  return queue.length + running;
}

function createJob({ userId, url, title, kind, height, section }) {
  const id = crypto.randomUUID();
  const job = {
    id,
    userId,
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
    dir: path.join(config.JOBS_ROOT, id),
    child: null,
    cancelled: false,
    streams: 0,
    createdAt: Date.now(),
    finishedAt: 0,
  };
  jobs.set(id, job);
  queue.push(id);
  dirty = true;
  pump();
  return job;
}

function pump() {
  while (running < config.MAX_CONCURRENT && queue.length) {
    const job = jobs.get(queue.shift());
    if (job && job.state === 'queued') startJob(job);
  }
}

function startJob(job) {
  running++;
  job.state = 'downloading';
  job.phase = 'Starting';
  dirty = true;
  fs.mkdirSync(job.dir, { recursive: true });

  const child = spawnYtDlp(buildArgs(job));
  job.child = child;
  const errTail = [];
  let settled = false;
  const killTimer = setTimeout(() => child.kill(), config.JOB_TIMEOUT_MS);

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
    const idx = queue.indexOf(job.id);
    if (idx >= 0) queue.splice(idx, 1);
  } else if (job.state === 'downloading' && job.child) {
    job.cancelled = true;
    job.phase = 'Cancelling';
    job.child.kill();
  }
  dirty = true;
}

// Deletes finished files (and their queue entries) once they're older than CLEANUP_AFTER_MS.
// The history entry stays, so the user can re-download.
function expireOldJobs() {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (job.state === 'queued' || job.state === 'downloading') continue;
    if (now - (job.finishedAt || job.createdAt) > config.CLEANUP_AFTER_MS) {
      removeDir(job);
      jobs.delete(job.id);
      dirty = true;
    }
  }
}

// ----- live updates (server-sent events) -----

function addClient(res, userId) {
  const client = { res, userId };
  clients.add(client);
  res.write(`data: ${JSON.stringify(snapshotFor(userId))}\n\n`);
  return () => clients.delete(client);
}

// Push each user's job list to their open event streams, at most every 400 ms.
setInterval(() => {
  if (!dirty || clients.size === 0) return;
  dirty = false;
  for (const { res, userId } of clients) {
    res.write(`data: ${JSON.stringify(snapshotFor(userId))}\n\n`);
  }
}, 400);

setInterval(expireOldJobs, 5 * 60 * 1000).unref();

module.exports = {
  clampHeight, buildSection, createJob, getJob, snapshotFor, cancelJob, removeDir,
  activeCount, runningCount: () => running, addClient, markDirty: () => { dirty = true; },
  jobs,
};
