
'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, hashPassword } = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));

const sessions = new Map();
const attempts = new Map();

function fail(message) {
  throw new Error(message);
}

function route(method, routePath, handler, open = false) {
  app[method]('/api' + routePath, async (req, res) => {
    try {
      const sessionToken = req.get('Authorization') || '';
      const userId = sessions.get(sessionToken);
      const user = userId
        ? db.prepare('SELECT * FROM users WHERE id = ?').get(userId)
        : null;

      if (!open && !user) {
        return res.status(401).json({ error: 'Connecte-toi' });
      }

      const result = await handler(req, user);
      return res.json(result || { ok: true });
    } catch (error) {
      const message = error && error.message
        ? error.message
        : 'Erreur serveur';

      return res.status(400).json({ error: message });
    }
  });
}

function openSession(id) {
  const token = crypto.randomUUID();
  sessions.set(token, id);
  return { session: token };
}

function checkName(name) {
  if (
    typeof name !== 'string' ||
    !/^[a-zA-Z0-9_]{3,20}$/.test(name)
  ) {
    fail('Pseudo : 3 à 20 lettres, chiffres ou _');
  }
}

function checkPassword(password) {
  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 200
  ) {
    fail('Mot de passe : entre 8 et 200 caractères');
  }
}

function samePassword(password, user) {
  if (typeof password !== 'string' || password.length > 200) {
    return false;
  }

  const actual = Buffer.from(
    hashPassword(password, user.salt),
    'hex'
  );

  const expected = Buffer.from(user.hash, 'hex');

  return actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected);
}

// INSCRIPTION
route('post', '/register', req => {
  const { name, password } = req.body || {};

  checkName(name);
  checkPassword(password);

  if (name.toLowerCase() === 'owner') {
    fail('Pseudo réservé');
  }

  const exists = db.prepare(
    'SELECT 1 FROM users WHERE name = ?'
  ).get(name);

  if (exists) fail('Pseudo déjà pris');

  const salt = crypto.randomBytes(16).toString('hex');

  const result = db.prepare(
    'INSERT INTO users (name, salt, hash) VALUES (?, ?, ?)'
  ).run(
    name,
    salt,
    hashPassword(password, salt)
  );

  return openSession(result.lastInsertRowid);
}, true);

// CONNEXION
route('post', '/login', req => {
  const body = req.body || {};

  const name = typeof body.name === 'string'
    ? body.name.trim()
    : '';

  const password = body.password;

  const key = req.ip + ':' + name.toLowerCase();
  const now = Date.now();

  const recent = (attempts.get(key) || [])
    .filter(t => now - t < 10 * 60 * 1000);

  if (recent.length >= 8) {
    fail('Trop d’essais, attends 10 minutes');
  }

  const user = db.prepare(
    'SELECT * FROM users WHERE name = ?'
  ).get(name);

  if (!user || !samePassword(password, user)) {
    attempts.set(key, [...recent, now]);
    fail('Identifiants incorrects');
  }

  attempts.delete(key);

  return openSession(user.id);
}, true);

// PROFIL
route('get', '/me', (req, user) => {
  const {
    salt,
    hash,
    token,
    ...profile
  } = user;

  const setting = db.prepare(
    "SELECT value FROM settings WHERE key = 'credit'"
  ).get();

  return {
    ...profile,
    hasToken: Boolean(token),
    credit: setting ? setting.value : ''
  };
});

// MODIFIER LE PROFIL
route('put', '/profile', (req, user) => {
  const body = req.body || {};
  const profile = { ...user, ...body };

  checkName(profile.name);

  if (
    profile.name.toLowerCase() === 'owner' &&
    user.role !== 'owner'
  ) {
    fail('Pseudo réservé');
  }

  for (const color of [
    profile.color1,
    profile.color2
  ]) {
    if (
      typeof color !== 'string' ||
      !/^#[0-9a-fA-F]{6}$/.test(color)
    ) {
      fail('Couleur invalide');
    }
  }

  for (const url of [
    profile.avatar,
    profile.banner,
    profile.background
  ]) {
    if (
      url &&
      (
        typeof url !== 'string' ||
        !/^https:\/\/[^\s"'()<>\\]{1,500}$/.test(url)
      )
    ) {
      fail('Les images doivent être des liens HTTPS');
    }
  }

  const duplicate = db.prepare(
    'SELECT 1 FROM users WHERE name = ? AND id != ?'
  ).get(profile.name, user.id);

  if (duplicate) fail('Pseudo déjà pris');

  db.prepare(`
    UPDATE users
    SET name = ?, bio = ?, avatar = ?, banner = ?,
        color1 = ?, color2 = ?, background = ?
    WHERE id = ?
  `).run(
    profile.name,
    String(profile.bio || '').slice(0, 190),
    profile.avatar || '',
    profile.banner || '',
    profile.color1,
    profile.color2,
    profile.background || '',
    user.id
  );
});

// CHANGER LE MOT DE PASSE
route('put', '/password', (req, user) => {
  const body = req.body || {};

  if (!samePassword(body.current, user)) {
    fail('Mot de passe actuel incorrect');
  }

  checkPassword(body.next);

  const salt = crypto.randomBytes(16).toString('hex');

  db.prepare(
    'UPDATE users SET salt = ?, hash = ? WHERE id = ?'
  ).run(
    salt,
    hashPassword(body.next, salt),
    user.id
  );

  for (const [token, id] of sessions) {
    if (id === user.id) {
      sessions.delete(token);
    }
  }

  return openSession(user.id);
});

// MODIFIER LE CRÉDIT
route('put', '/credit', (req, user) => {
  if (user.role !== 'owner') {
    fail('Réservé à l’owner');
  }

  const credit = String(
    (req.body || {}).credit || ''
  ).slice(0, 120);

  db.prepare(
    "UPDATE settings SET value = ? WHERE key = 'credit'"
  ).run(credit);
});

// GESTION DES RÔLES
route('put', '/role', (req, user) => {
  if (user.role !== 'owner') {
    fail('Réservé à l’owner');
  }

  const body = req.body || {};

  const name = typeof body.name === 'string'
    ? body.name.trim()
    : '';

  checkName(name);

  const target = db.prepare(
    'SELECT id, role FROM users WHERE name = ?'
  ).get(name);

  if (!target) fail('Utilisateur introuvable');

  if (target.role === 'owner') {
    fail('Le rôle owner ne peut pas être modifié ici');
  }

  const nextRole = body.admin === true
    ? 'admin'
    : 'member';

  db.prepare(
    'UPDATE users SET role = ? WHERE id = ?'
  ).run(nextRole, target.id);
});

// TEST DU SERVEUR
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'lunaria'
  });
});

// ROUTES DES BOTS
require('./bots')(app, route);

// FICHIERS PUBLICS
const publicFiles = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/style.css': 'style.css',
  '/app.js': 'app.js',
  '/icon.jpg': 'icon.jpg'
};

app.get(Object.keys(publicFiles), (req, res, next) => {
  const file = publicFiles[req.path];

  if (!file) return next();

  res.sendFile(
    path.join(__dirname, file),
    error => {
      if (error && !res.headersSent) next(error);
    }
  );
});

// ROUTES API INCONNUES
app.use('/api', (req, res) => {
  res.status(404).json({
    error: 'Route API introuvable'
  });
});

// GESTION DES ERREURS
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const status =
    error instanceof SyntaxError && error.status === 400
      ? 400
      : 500;

  res.status(status).json({
    error: status === 400
      ? 'JSON invalide'
      : 'Erreur serveur'
  });
});

// DÉMARRAGE
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Lunaria écoute sur le port ${PORT}`);
});
