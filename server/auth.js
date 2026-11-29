// Accounts, password hashing and cookie sessions.
const crypto = require('crypto');
const { promisify } = require('util');
const config = require('./config');
const { users, sessions } = require('./db');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'sid';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hex] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const key = await scrypt(password, salt, expected.length);
  return crypto.timingSafeEqual(key, expected);
}

// Creates the admin account on first start, if ADMIN_PASSWORD is set and the account doesn't exist.
async function seedAdmin() {
  if (!config.ADMIN_PASSWORD) return;
  if (users.byName(config.ADMIN_USERNAME)) return;
  users.create(config.ADMIN_USERNAME, await hashPassword(config.ADMIN_PASSWORD));
  console.log(`Created admin account "${config.ADMIN_USERNAME}".`);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = config.SESSION_DAYS * 24 * 60 * 60 * 1000;
  sessions.create(sha256(token), userId, ttl);
  const parts = [
    `${SESSION_COOKIE}=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/',
    `Max-Age=${Math.floor(ttl / 1000)}`,
  ];
  if (config.COOKIE_SECURE) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function endSession(req, res) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) sessions.remove(sha256(token));
  res.append('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${config.COOKIE_SECURE ? '; Secure' : ''}`);
}

// Returns { id, username } for a valid session cookie, otherwise null.
function currentUser(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const row = sessions.find(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.user_id, username: row.username };
}

// Pages redirect to the login screen; API calls get a 401 JSON error.
function requireUser(req, res, next) {
  const user = currentUser(req);
  if (user) {
    req.user = user;
    return next();
  }
  if (req.originalUrl.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in.' });
  return res.redirect('/login');
}

function signupOpen() {
  return config.ALLOW_SIGNUP || (users.count() === 0 && config.IS_LOCAL);
}

module.exports = {
  hashPassword, verifyPassword, seedAdmin, startSession, endSession,
  currentUser, requireUser, signupOpen, sha256,
};
