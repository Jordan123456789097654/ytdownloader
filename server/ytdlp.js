// yt-dlp helpers: link checks, metadata lookups, and keeping yt-dlp up to date.
const { spawn } = require('child_process');
const config = require('./config');

const ALLOWED_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be',
]);

function isYouTubeUrl(raw) {
  try {
    const u = new URL(raw);
    return (u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function lastLine(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].replace(/^ERROR:\s*/, '') : '';
}

// Adds the proxy flag (if configured) to every yt-dlp call.
function withProxy(args) {
  return config.YTDLP_PROXY ? ['--proxy', config.YTDLP_PROXY, ...args] : args;
}

// Spawns yt-dlp with the given arguments.
function spawnYtDlp(args) {
  return spawn(config.YTDLP_CMD, [...config.YTDLP_PREFIX, ...withProxy(args)], { windowsHide: true });
}

// Runs yt-dlp and resolves with stdout (used for metadata lookups).
function runYtDlp(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawnYtDlp(args);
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

// Looks up a video, or a playlist when `playlist` is true.
async function getInfo(target, playlist) {
  const args = playlist
    ? ['-J', '--flat-playlist', '--yes-playlist', '--playlist-end', String(config.MAX_ITEMS), '--no-warnings', target]
    : ['-J', '--no-playlist', '--no-warnings', target];
  const info = JSON.parse(await runYtDlp(args, config.INFO_TIMEOUT_MS));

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

// Upgrades yt-dlp in place. `isBusy()` lets the caller skip while downloads are running.
function updateYtDlp(isBusy) {
  if (isBusy()) return console.log('yt-dlp update skipped: downloads in progress.');
  const args = config.YTDLP_BINARY
    ? ['-U']
    : ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '-U', 'yt-dlp'];
  const child = spawn(config.YTDLP_CMD, args, { windowsHide: true });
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

module.exports = { isYouTubeUrl, lastLine, spawnYtDlp, runYtDlp, getInfo, updateYtDlp };
