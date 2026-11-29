// Sliding-window rate limits kept in memory, keyed by bucket and client IP.
const config = require('./config');

const hits = new Map(); // "bucket:ip" -> timestamps (ms)

function recent(key, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  hits.set(key, arr);
  return arr;
}

// Records `n` hits in a bucket. Returns 0 if allowed, otherwise seconds to wait.
function take(bucket, ip, n = 1) {
  const { max, windowMs } = config.LIMITS[bucket];
  const arr = recent(`${bucket}:${ip}`, windowMs);
  if (arr.length + n > max) return Math.max(1, Math.ceil((arr[0] + windowMs - Date.now()) / 1000));
  const now = Date.now();
  for (let i = 0; i < n; i++) arr.push(now);
  return 0;
}

// Counts a failure in a bucket without checking it.
function record(bucket, ip) {
  const { windowMs } = config.LIMITS[bucket];
  recent(`${bucket}:${ip}`, windowMs).push(Date.now());
}

// True once the bucket has reached its maximum within its window.
function isBlocked(bucket, ip) {
  const { max, windowMs } = config.LIMITS[bucket];
  return recent(`${bucket}:${ip}`, windowMs).length >= max;
}

// Forget IPs that have been quiet for a while so the map can't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, arr] of hits) {
    if (!arr.length || now - arr[arr.length - 1] > 60 * 60 * 1000) hits.delete(key);
  }
}, 10 * 60 * 1000).unref();

module.exports = { take, record, isBlocked };
