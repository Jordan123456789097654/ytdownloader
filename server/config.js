// All settings come from environment variables. Defaults suit local use.
const path = require('path');
const os = require('os');

const env = process.env;
const HOST = env.HOST || '127.0.0.1';
const IS_LOCAL = HOST === '127.0.0.1' || HOST === 'localhost';
const MIN = 60 * 1000;

module.exports = {
  PORT: Number(env.PORT) || 3000,
  HOST,
  IS_LOCAL,

  ROOT_DIR: path.join(__dirname, '..'),
  PUBLIC_DIR: path.join(__dirname, '..', 'public'),
  DATA_DIR: env.DATA_DIR || path.join(__dirname, '..', 'data'),
  JOBS_ROOT: path.join(os.tmpdir(), 'ytdl-jobs'),

  // Accounts. The admin account is created on first start from ADMIN_PASSWORD (APP_PASSWORD also works).
  ADMIN_USERNAME: env.ADMIN_USERNAME || 'admin',
  ADMIN_PASSWORD: env.ADMIN_PASSWORD || env.APP_PASSWORD || '',
  ALLOW_SIGNUP: env.ALLOW_SIGNUP === '1',   // local dev defaults to allowing the first account to be created
  SESSION_DAYS: 30,
  COOKIE_SECURE: env.COOKIE_SECURE ? env.COOKIE_SECURE === '1' : !IS_LOCAL,
  TRUST_PROXY: env.TRUST_PROXY ? env.TRUST_PROXY === '1' : !IS_LOCAL,

  // Downloads.
  MAX_CONCURRENT: Number(env.MAX_CONCURRENT) || 2,
  MAX_QUEUE: Number(env.MAX_QUEUE) || 100,
  MAX_ITEMS: 200,
  MAX_BATCH: 25,
  HISTORY_LIMIT: 300,
  JOB_TIMEOUT_MS: 30 * MIN,
  INFO_TIMEOUT_MS: 2 * MIN,
  CLEANUP_AFTER_MS: (Number(env.CLEANUP_AFTER_MINUTES) || 60) * MIN,

  // yt-dlp: a binary if YTDLP is set, otherwise `python -m yt_dlp`.
  YTDLP_CMD: env.YTDLP || env.PYTHON || 'python',
  YTDLP_PREFIX: env.YTDLP ? [] : ['-m', 'yt_dlp'],
  YTDLP_BINARY: Boolean(env.YTDLP),
  YTDLP_PROXY: env.YTDLP_PROXY || '',
  AUTO_UPDATE: env.YTDLP_AUTO_UPDATE !== '0',
  UPDATE_EVERY_MS: (Number(env.YTDLP_UPDATE_HOURS) || 12) * 60 * MIN,

  // Rate limits, per client IP.
  LIMITS: {
    download: { max: 30, windowMs: 10 * MIN },   // job creations
    info: { max: 60, windowMs: 10 * MIN },       // link lookups (each batch link counts)
    authFail: { max: 10, windowMs: 15 * MIN },   // wrong passwords
  },
};
