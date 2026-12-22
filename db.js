const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const dbPath = process.env.DB_PATH || path.join(__dirname, 'lunaria.db');
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const dbWasNew = !fs.existsSync(dbPath) || fs.statSync(dbPath).size === 0;
if (process.env.RENDER && !process.env.DB_PATH) {
  console.warn('[Lunaria] DB_PATH absent : la base SQLite utilise le stockage local du service et peut ne pas survivre à un redéploiement. Configure DB_PATH sur un disque persistant Render.');
}
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = FULL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  handle TEXT NOT NULL DEFAULT '',
  email TEXT UNIQUE COLLATE NOCASE,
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
CREATE TABLE IF NOT EXISTS email_verifications (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS scripts (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('bot','protect')),
  content TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'community' CHECK (visibility IN ('community','private'))
);
CREATE TABLE IF NOT EXISTS bot_slots (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 3),
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, slot)
);
CREATE TABLE IF NOT EXISTS bot_installs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 3),
  script_id INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, slot, script_id)
);
CREATE TABLE IF NOT EXISTS installs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  script_id INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, script_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS friendships (
  id INTEGER PRIMARY KEY,
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted')),
  created_at INTEGER NOT NULL,
  UNIQUE(requester_id, addressee_id),
  CHECK(requester_id <> addressee_id)
);
CREATE INDEX IF NOT EXISTS friendships_people_idx ON friendships(requester_id, addressee_id, status);
CREATE TABLE IF NOT EXISTS private_messages (
  id INTEGER PRIMARY KEY,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  CHECK(sender_id <> recipient_id)
);
CREATE INDEX IF NOT EXISTS private_messages_pair_idx ON private_messages(sender_id, recipient_id, id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const hashPassword = (password, salt) =>
  crypto.scryptSync(password, salt, 32).toString('hex');

// Migration douce des bases déjà créées avant la visibilité des scripts.
try { db.exec("ALTER TABLE scripts ADD COLUMN visibility TEXT NOT NULL DEFAULT 'community'"); } catch (error) {
  if (!String(error.message).includes('duplicate column')) throw error;
}

// Identifiants publics et email vérifié (migration sans perte des comptes existants).
try { db.exec("ALTER TABLE users ADD COLUMN handle TEXT NOT NULL DEFAULT ''"); } catch (error) {
  if (!String(error.message).includes('duplicate column')) throw error;
}
try { db.exec("ALTER TABLE users ADD COLUMN email TEXT"); } catch (error) {
  if (!String(error.message).includes('duplicate column')) throw error;
}
db.prepare("UPDATE users SET handle=lower(name) WHERE handle='' OR handle IS NULL").run();
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_handle_unique ON users(handle COLLATE NOCASE)");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email COLLATE NOCASE) WHERE email IS NOT NULL");
db.exec(`CREATE TABLE IF NOT EXISTS email_verifications (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
)`);

// Durée de connexion du bot : null quand il est hors ligne.
try { db.exec("ALTER TABLE bot_slots ADD COLUMN connected_at INTEGER"); } catch (error) {
  if (!String(error.message).includes('duplicate column')) throw error;
}

// Migre l'ancien bot unique vers l'emplacement 1, sans perdre son token chiffré.
db.prepare(`INSERT OR IGNORE INTO bot_slots (user_id, slot, token, created_at)
  SELECT id, 1, token, ? FROM users WHERE token IS NOT NULL`).run(Date.now());

// Crée le compte owner au premier démarrage seulement
if (!db.prepare("SELECT 1 FROM users WHERE role = 'owner'").get()) {
  const password = process.env.OWNER_PASSWORD;
  if (!password) throw new Error('Définis OWNER_PASSWORD sur le serveur');
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users (name, salt, hash, role) VALUES (?, ?, ?, ?)')
    .run('owner', salt, hashPassword(password, salt), 'owner');
}

db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
  .run('credit', 'Créé par KIOZI');
// Actualise uniquement l'ancien crédit par défaut, sans écraser un choix personnalisé de l'Owner.
db.prepare("UPDATE settings SET value = 'Créé par KIOZI' WHERE key = 'credit' AND lower(value) = 'créé par owner'").run();

module.exports = { db, hashPassword, dbWasNew };


// Notifications persistantes (centre de notifications Lunaria).
db.exec(`
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, read_at, id);
`);

// Ratings publiques, modifiables par leur auteur.
db.exec(`CREATE TABLE IF NOT EXISTS creator_ratings (id INTEGER PRIMARY KEY, creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, rater_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), created_at INTEGER NOT NULL, UNIQUE(creator_id,rater_id), CHECK(creator_id<>rater_id)); CREATE INDEX IF NOT EXISTS creator_ratings_target_idx ON creator_ratings(creator_id); CREATE TABLE IF NOT EXISTS script_ratings (id INTEGER PRIMARY KEY, script_id INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE, rater_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), created_at INTEGER NOT NULL, UNIQUE(script_id,rater_id)); CREATE INDEX IF NOT EXISTS script_ratings_target_idx ON script_ratings(script_id);`);

db.exec(`CREATE TABLE IF NOT EXISTS bot_custom_scripts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, slot INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 3), title TEXT NOT NULL, source TEXT NOT NULL, commands_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS bot_custom_scripts_owner_idx ON bot_custom_scripts(user_id,slot,enabled);`);


// Connexion GitHub par utilisateur : jeton chiffré au repos, jamais renvoyé au navigateur.
db.exec(`CREATE TABLE IF NOT EXISTS github_connections (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_encrypted TEXT NOT NULL,
  github_login TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`);
