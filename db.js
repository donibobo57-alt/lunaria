const Database = require('better-sqlite3');
const crypto = require('crypto');

const db = new Database(process.env.DB_PATH || 'lunaria.db');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin','owner')),
  bio TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  banner TEXT NOT NULL DEFAULT '',
  color1 TEXT NOT NULL DEFAULT '#b9a6e0',
  color2 TEXT NOT NULL DEFAULT '#f4b6c8',
  background TEXT NOT NULL DEFAULT '',
  token TEXT
);
CREATE TABLE IF NOT EXISTS scripts (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('bot','protect')),
  content TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS installs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  script_id INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, script_id)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const hashPassword = (password, salt) =>
  crypto.scryptSync(password, salt, 32).toString('hex');

// Crée le compte owner au premier démarrage seulement
if (!db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) {
  const password = process.env.OWNER_PASSWORD;
  if (!password) throw new Error('Définis OWNER_PASSWORD sur le serveur');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users (name, salt, hash, role) VALUES (?, ?, ?, ?)')
    .run('owner', salt, hashPassword(password, salt), 'owner');
}

db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
  .run('credit', 'Créé par owner');

module.exports = { db, hashPassword };
