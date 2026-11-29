// SQLite storage (built into Node 22.13+, no native build needed).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(config.DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(config.DATA_DIR, 'app.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    thumbnail TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    height INTEGER NOT NULL DEFAULT 0,
    start_at TEXT NOT NULL DEFAULT '',
    end_at TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_user_time ON history(user_id, created_at);
`);

const stmt = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
  userCount: db.prepare('SELECT COUNT(*) AS n FROM users'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'),

  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  sessionByHash: db.prepare(`
    SELECT s.expires_at, u.id AS user_id, u.username
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),

  insertHistory: db.prepare(`
    INSERT INTO history (id, user_id, url, title, thumbnail, kind, height, start_at, end_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  historyById: db.prepare('SELECT * FROM history WHERE id = ? AND user_id = ?'),
  listHistory: db.prepare('SELECT * FROM history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'),
  deleteHistory: db.prepare('DELETE FROM history WHERE id = ? AND user_id = ?'),
  clearHistory: db.prepare('DELETE FROM history WHERE user_id = ?'),
  trimHistory: db.prepare(`
    DELETE FROM history WHERE user_id = ? AND id NOT IN (
      SELECT id FROM history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?)`),
};

const users = {
  count: () => stmt.userCount.get().n,
  byName: (username) => stmt.userByName.get(username),
  byId: (id) => stmt.userById.get(id),
  create: (username, passwordHash) => stmt.insertUser.run(username, passwordHash, Date.now()).lastInsertRowid,
};

const sessions = {
  create: (tokenHash, userId, ttlMs) => {
    const now = Date.now();
    stmt.insertSession.run(tokenHash, userId, now, now + ttlMs);
  },
  find: (tokenHash) => stmt.sessionByHash.get(tokenHash),
  remove: (tokenHash) => stmt.deleteSession.run(tokenHash),
  purge: () => stmt.purgeSessions.run(Date.now()),
};

const history = {
  add: (row) => {
    stmt.insertHistory.run(row.id, row.userId, row.url, row.title, row.thumbnail || '', row.kind,
      row.height || 0, row.start || '', row.end || '', Date.now());
    // Keep only the newest entries per user.
    stmt.trimHistory.run(row.userId, row.userId, config.HISTORY_LIMIT);
  },
  get: (id, userId) => stmt.historyById.get(id, userId),
  list: (userId) => stmt.listHistory.all(userId, config.HISTORY_LIMIT),
  remove: (id, userId) => stmt.deleteHistory.run(id, userId),
  clear: (userId) => stmt.clearHistory.run(userId),
};

module.exports = { db, users, sessions, history };
