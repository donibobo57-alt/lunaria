const express = require('express');
const crypto = require('crypto');
const { db, hashPassword } = require('./db');

const app = express();
app.use(express.json({ limit: '50kb' }));
const sessions = new Map();
const attempts = new Map();

function fail(message) { throw new Error(message); }

function route(method, path, handler, open = false) {
  app[method]('/api' + path, async (req, res) => {
    try {
      const id = sessions.get(req.headers.authorization);
      const user = id && db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!open && !user) return res.status(401).json({ error: 'Connecte-toi' });
      res.json((await handler(req, user)) || { ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
}

function openSession(id) {
  const token = crypto.randomUUID();
  sessions.set(token, id);
  return { session: token };
}

function checkName(name) {
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(name)) fail('Pseudo : 3 à 20 lettres, chiffres ou _');
}
function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 8) fail('Mot de passe : 8 caractères minimum');
}
function samePassword(password, user) {
  const a = Buffer.from(hashPassword(String(password), user.salt));
  return crypto.timingSafeEqual(a, Buffer.from(user.hash));
}

route('post', '/register', req => {
  const { name, password } = req.body;
  checkName(name);
  checkPassword(password);
  if (name.toLowerCase() === 'owner') fail('Pseudo réservé');
  if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) fail('Pseudo déjà pris');
  const salt = crypto.randomBytes(16).toString('hex');
  const result = db.prepare('INSERT INTO users (name, salt, hash) VALUES (?, ?, ?)')
    .run(name, salt, hashPassword(password, salt));
  return openSession(result.lastInsertRowid);
}, true);

route('post', '/login', req => {
  const name = String(req.body.name);
  const key = req.ip + name.toLowerCase();
  const now = Date.now();
  const recent = (attempts.get(key) || []).filter(t => now - t < 600000);
  if (recent.length >= 8) fail('Trop d’essais, attends 10 minutes');
  const user = db.prepare('SELECT * FROM users WHERE name = ?').get(name);
  if (!user || !samePassword(req.body.password, user)) {
    attempts.set(key, [...recent, now]);
    fail('Identifiants incorrects');
  }
  attempts.delete(key);
  return openSession(user.id);
}, true);

route('get', '/me', (req, user) => {
  const { salt, hash, token, ...profile } = user;
  const credit = db.prepare("SELECT value FROM settings WHERE key = 'credit'").get().value;
  return { ...profile, hasToken: !!token, credit };
});

route('put', '/profile', (req, user) => {
  const p = { ...user, ...req.body };
  checkName(p.name);
  if (p.name.toLowerCase() === 'owner' && user.role !== 'owner') fail('Pseudo réservé');
  for (const c of [p.color1, p.color2]) {
    if (!/^#[0-9a-fA-F]{6}$/.test(c)) fail('Couleur invalide');
  }
  for (const url of [p.avatar, p.banner, p.background]) {
    if (url && !/^https:\/\/[^\s"'()<>\\]{1,500}$/.test(url)) fail('L’image doit être un lien https');
  }
  if (db.prepare('SELECT 1 FROM users WHERE name = ? AND id != ?').get(p.name, user.id)) fail('Pseudo déjà pris');
  db.prepare(`UPDATE users SET name = ?, bio = ?, avatar = ?, banner = ?,
    color1 = ?, color2 = ?, background = ? WHERE id = ?`)
    .run(p.name, String(p.bio).slice(0, 190), p.avatar, p.banner, p.color1, p.color2, p.background, user.id);
});

route('put', '/password', (req, user) => {
  if (!samePassword(req.body.current, user)) fail('Mot de passe actuel incorrect');
  checkPassword(req.body.next);
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?')
    .run(salt, hashPassword(req.body.next, salt), user.id);
  for (const [token, id] of sessions) if (id === user.id) sessions.delete(token);
  return openSession(user.id);
});

route('put', '/credit', (req, user) => {
  if (user.role !== 'owner') fail('Réservé à l’owner');
  db.prepare("UPDATE settings
