
'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { db, hashPassword, dbWasNew } = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const sessionHash = token => crypto.createHash('sha256').update(token).digest('hex');
const attempts = new Map();
const registrationAttempts = new Map();
const RATE_LIMIT_MAP_MAX = 5000;
let databaseHealth = { status: 'starting', checkedAt: null, errors: [], userCount: null };
function recentAttempts(store, key, windowMs, now = Date.now()) {
  const recent = (store.get(key) || []).filter(time => Number.isFinite(time) && now - time < windowMs);
  if (recent.length) store.set(key, recent);
  else store.delete(key);
  if (store.size > RATE_LIMIT_MAP_MAX) {
    for (const [candidate, times] of store) {
      const latest = times[times.length - 1] || 0;
      if (!times.length || now - latest >= windowMs) store.delete(candidate);
      if (store.size <= RATE_LIMIT_MAP_MAX * 0.8) break;
    }
    while (store.size > RATE_LIMIT_MAP_MAX) store.delete(store.keys().next().value);
  }
  return recent;
}

class HttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function fail(message, status = 400) {
  throw new HttpError(message, status);
}

function route(method, routePath, handler, open = false) {
  app[method]('/api' + routePath, async (req, res) => {
    try {
      const sessionToken = req.get('Authorization') || '';
      const savedSession = sessionToken
        ? db.prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?')
            .get(sessionHash(sessionToken), Date.now())
        : null;
      const user = savedSession
        ? db.prepare('SELECT * FROM users WHERE id = ?').get(savedSession.user_id)
        : null;

      if (!open && !user) {
        return res.status(401).json({ error: 'Connecte-toi' });
      }
      if (databaseHealth.status === 'degraded') {
        return res.status(503).json({ error: 'Base de données en cours de récupération : accès temporairement suspendu pour protéger les données.' });
      }
      if (!open && user && readSetting('app_locked','false')==='true' && user.role!=='owner' && routePath!=='/logout') {
        return res.status(423).json({ error: 'Lunaria est en mode maintenance. Seul l’Owner peut accéder à l’application pour le moment.' });
      }

      const result = await handler(req, user);
      let responseData = result || { ok: true };
      // Toute mutation métier déclenche une sauvegarde chiffrée vérifiée.
      // Les connexions/déconnexions seules ne justifient pas un snapshot complet.
      if (['post', 'put', 'patch', 'delete'].includes(method) &&
          !['/login', '/logout'].includes(routePath) &&
          !routePath.startsWith('/owner/backups')) {
        writeSetting('last_mutation_at', String(Date.now()));
        const backup = await createFullBackup('api-mutation-' + method + '-' + routePath);
        if (!backup.remote) {
          lastAutomaticBackup = 0;
          console.error('[Lunaria] Mutation enregistrée mais sauvegarde distante non confirmée :', routePath, backup.remoteError || backup.message || 'sauvegarde déjà en cours');
          if (responseData && typeof responseData === 'object' && !Array.isArray(responseData)) {
            responseData.backupWarning = 'La sauvegarde distante n’a pas encore été confirmée. Réessaie dans un instant.';
          } else {
            responseData = { ok: true, backupWarning: 'La sauvegarde distante n’a pas encore été confirmée. Réessaie dans un instant.' };
          }
        }
      }
      return res.json(responseData);
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.status).json({ error: error.message });
      }

      console.error(
        '[Lunaria] Erreur API ' + method.toUpperCase() + ' ' + routePath + ':',
        error && (error.stack || error.message) ? (error.stack || error.message) : error
      );
      return res.status(500).json({
        error: 'Une erreur interne est survenue. Réessaie plus tard.'
      });
    }
  });
}

function openSession(id) {
  const token = crypto.randomUUID();
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sessionHash(token), id, now, now + SESSION_TTL);
  return { session: token };
}

function cleanupExpiredSessions() {
  try {
    const result = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    if (result.changes) console.log('[Lunaria] Sessions expirées nettoyées : ' + result.changes);
  } catch (error) {
    console.error('[Lunaria] Nettoyage des sessions impossible :', error.message);
  }
}
cleanupExpiredSessions();
setInterval(cleanupExpiredSessions, 60 * 60 * 1000).unref?.();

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
    password.length > 200 ||
    !/[A-Z]/.test(password) ||
    !/[0-9]/.test(password) ||
    !/[^A-Za-z0-9]/.test(password)
  ) {
    fail('Mot de passe : 8 caractères minimum, avec au moins une majuscule, un chiffre et un caractère spécial.');
  }
}

function checkHandle(handle) {
  if (typeof handle !== 'string' || !/^[a-zA-Z0-9._]{2,32}$/.test(handle)) {
    fail('Identifiant @ : 2 à 32 caractères (lettres, chiffres, point ou _).');
  }
}
function checkProfileImage(value, label) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 3800000) fail(label + ' trop volumineuse.');
  if (/^https:\/\/[^\s"'()<>\\]{1,500}$/.test(value)) return value;
  if (/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(value)) return value;
  fail(label + ' : utilise une image JPG, PNG ou WebP.');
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

// INSCRIPTION SANS VERIFICATION EMAIL : mot de passe robuste + session directe.
route('post', '/register', req => {
  if(readSetting('app_locked','false')==='true') fail('Lunaria est en mode maintenance : les inscriptions sont suspendues.');
  const now = Date.now(), ip = req.ip || 'unknown';
  const recent = recentAttempts(registrationAttempts, ip, 60 * 60 * 1000, now);
  if (recent.length >= 8) fail('Trop de demandes depuis cette connexion. Réessaie plus tard.');
  registrationAttempts.set(ip, [...recent, now]);

  const body = req.body || {};
  const email = body.email ? String(body.email).trim().toLowerCase() : null;
  const name = String(body.name || '').trim();
  const handle = String(body.handle || '').trim().toLowerCase();
  checkName(name);
  checkHandle(handle);
  checkPassword(body.password);
  if (name.toLowerCase() === 'owner') fail('Pseudo réservé.');
  if (db.prepare('SELECT 1 FROM users WHERE name=? COLLATE NOCASE').get(name)) fail('Pseudo déjà pris.');
  if (db.prepare('SELECT 1 FROM users WHERE handle=? COLLATE NOCASE').get(handle)) fail('Identifiant @ déjà utilisé.');

  const color1 = /^#[0-9a-fA-F]{6}$/.test(body.color1) ? body.color1 : '#d9c7f5';
  const color2 = /^#[0-9a-fA-F]{6}$/.test(body.color2) ? body.color2 : '#f3c9dc';
  const avatar = checkProfileImage(body.avatar, 'Photo de profil');
  const banner = checkProfileImage(body.banner, 'Bannière');
  const salt = crypto.randomBytes(16).toString('hex');
  const result = db.prepare('INSERT INTO users(name,handle,email,salt,hash,bio,avatar,banner,color1,color2) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(name, handle, email, salt, hashPassword(body.password, salt), String(body.bio || '').slice(0, 190), avatar, banner, color1, color2);
  return openSession(result.lastInsertRowid);
}, true);

// CONNEXION
route('post', '/login', req => {
  const body = req.body || {};

  const name = typeof body.name === 'string'
    ? body.name.trim().replace(/^@/, '')
    : '';

  const password = body.password;

  const key = req.ip + ':' + name.toLowerCase();
  const now = Date.now();

  const recent = recentAttempts(attempts, key, 10 * 60 * 1000, now);

  if (recent.length >= 8) {
    fail('Trop d’essais, attends 10 minutes');
  }

  const user = db.prepare(
    'SELECT * FROM users WHERE name = ? COLLATE NOCASE OR handle = ? COLLATE NOCASE'
  ).get(name, name);

  if (!user || !samePassword(password, user)) {
    attempts.set(key, [...recent, now]);
    fail('Identifiants incorrects');
  }

  if(readSetting('app_locked','false')==='true' && user.role!=='owner') fail('Lunaria est en mode maintenance. Seul l’Owner peut se connecter.');
  attempts.delete(key);

  return openSession(user.id);
}, true);


// DÉCONNEXION ET SESSIONS DURABLES
route('post', '/logout', (req, user) => {
  const token = req.get('Authorization') || '';
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sessionHash(token));
});

// AMIS ET MESSAGES PRIVÉS (aucun système de salons)
function areFriends(a, b) {
  return !!db.prepare("SELECT 1 FROM friendships WHERE status = 'accepted' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))")
    .get(a, b, b, a);
}
route('get', '/friends', (req, user) => {
  const rows = db.prepare(`
    SELECT f.id, f.status, f.requester_id, f.addressee_id,
      u.id AS person_id, u.name, u.avatar, u.bio, u.role
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
    WHERE f.requester_id = ? OR f.addressee_id = ?
    ORDER BY f.created_at DESC
  `).all(user.id, user.id, user.id);
  return {
    friends: rows.filter(r => r.status === 'accepted').map(r => ({ id:r.person_id, name:r.name, avatar:r.avatar, bio:r.bio, friendshipId:r.id })),
    incoming: rows.filter(r => r.status === 'pending' && r.addressee_id === user.id).map(r => ({ id:r.person_id, name:r.name, avatar:r.avatar, requestId:r.id })),
    outgoing: rows.filter(r => r.status === 'pending' && r.requester_id === user.id).map(r => ({ id:r.person_id, name:r.name, avatar:r.avatar, requestId:r.id }))
  };
});
route('post', '/friends/request', (req, user) => {
  const name = String((req.body || {}).name || '').trim();
  checkName(name);
  const target = db.prepare('SELECT id FROM users WHERE name = ? COLLATE NOCASE').get(name);
  if (!target || target.id === user.id) fail('Utilisateur introuvable');
  const existing = db.prepare('SELECT id, status FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)')
    .get(user.id, target.id, target.id, user.id);
  if (existing) fail(existing.status === 'accepted' ? 'Vous êtes déjà amis' : 'Une demande existe déjà');
  db.prepare('INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, \'pending\', ?)')
    .run(user.id, target.id, Date.now());
  db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(target.id, 'friend', 'Nouvelle demande d’ami', user.name + ' souhaite devenir ton ami.', 'Amis', Date.now());
});
route('post', '/friends/:id/accept', (req, user) => {
  const requestId = Number(req.params.id);
  const request = db.prepare("SELECT requester_id FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'pending'")
    .get(requestId, user.id);
  if (!request) fail('Demande introuvable');
  const result = db.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ? AND addressee_id = ? AND status = 'pending'")
    .run(requestId, user.id);
  if (!result.changes) fail('Demande introuvable');
  db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(request.requester_id, 'friend', 'Demande acceptée', user.name + ' a accepté ta demande d’ami.', 'Amis', Date.now());
});
route('delete', '/friends/:id', (req, user) => {
  db.prepare('DELETE FROM friendships WHERE id = ? AND (requester_id = ? OR addressee_id = ?)')
    .run(Number(req.params.id), user.id, user.id);
});
route('get', '/messages/:id', (req, user) => {
  const other = Number(req.params.id);
  if (!Number.isSafeInteger(other) || !areFriends(user.id, other)) fail('Messages réservés aux amis');
  const rows = db.prepare(`SELECT id, sender_id AS senderId, recipient_id AS recipientId, body, created_at AS createdAt
    FROM private_messages WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)
    ORDER BY id DESC LIMIT 100`).all(user.id, other, other, user.id).reverse();
  db.prepare('UPDATE private_messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL')
    .run(Date.now(), other, user.id);
  return { messages: rows };
});
route('post', '/messages/:id', (req, user) => {
  const other = Number(req.params.id);
  const body = String((req.body || {}).body || '').trim();
  if (!Number.isSafeInteger(other) || !areFriends(user.id, other)) fail('Messages réservés aux amis');
  if (!body || body.length > 2000) fail('Message vide ou trop long (2000 caractères maximum)');
  db.prepare('INSERT INTO private_messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)')
    .run(user.id, other, body, Date.now());
  db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(other, 'message', 'Nouveau message privé', user.name + ' t’a envoyé un message.', 'Amis', Date.now());
});

// CENTRE DE NOTIFICATIONS
route('get', '/notifications', (req, user) => {
  const rows = db.prepare(`SELECT id, kind, title, body, link, created_at AS createdAt, read_at AS readAt
    FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50`).all(user.id);
  return { notifications: rows, unread: rows.filter(n => !n.readAt).length };
});
route('post', '/notifications/read', (req, user) => {
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id < 1) fail('Notification invalide');
  db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL')
    .run(Date.now(), id, user.id);
});
route('post', '/notifications/read-all', (req, user) => {
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
    .run(Date.now(), user.id);
});

// COMMUNAUTÉ DES CRÉATEURS ET NOTES
route('get', '/creators', (req,user) => db.prepare("SELECT u.id,u.name,u.handle,u.bio,u.avatar,u.banner,COUNT(DISTINCT s.id) AS scriptCount,ROUND(COALESCE((SELECT AVG(rating) FROM creator_ratings WHERE creator_id=u.id),0),1) AS profileRating,(SELECT COUNT(*) FROM creator_ratings WHERE creator_id=u.id) AS profileRatingCount FROM users u JOIN scripts s ON s.author_id=u.id WHERE s.visibility='community' AND s.approved=1 GROUP BY u.id ORDER BY profileRating DESC,scriptCount DESC,u.name COLLATE NOCASE").all());
route('get', '/creators/:id', (req,user) => {
 const id=Number(req.params.id); if(!Number.isSafeInteger(id)||id<1) fail('Créateur introuvable');
 const creator=db.prepare("SELECT u.id,u.name,u.handle,u.bio,u.avatar,u.banner,ROUND(COALESCE(AVG(r.rating),0),1) AS profileRating,COUNT(r.id) AS profileRatingCount,(SELECT rating FROM creator_ratings WHERE creator_id=u.id AND rater_id=?) AS myProfileRating FROM users u LEFT JOIN creator_ratings r ON r.creator_id=u.id WHERE u.id=? GROUP BY u.id").get(user.id,id);
 if(!creator) fail('Créateur introuvable');
 const scripts=db.prepare("SELECT s.id,s.title,s.description,s.type,s.content,ROUND(COALESCE(AVG(r.rating),0),1) AS rating,COUNT(r.id) AS ratingCount,(SELECT rating FROM script_ratings WHERE script_id=s.id AND rater_id=?) AS myRating FROM scripts s LEFT JOIN script_ratings r ON r.script_id=s.id WHERE s.author_id=? AND s.visibility='community' AND s.approved=1 GROUP BY s.id ORDER BY s.id DESC").all(user.id,id).map(s=>({...s,content:JSON.parse(s.content)}));
 if(!scripts.length) fail('Ce profil ne possède aucun script public'); return {creator,scripts};
});
route('post', '/creators/:id/rating', (req,user) => { const creatorId=Number(req.params.id), rating=Number((req.body||{}).rating); if(!Number.isSafeInteger(creatorId)||!Number.isInteger(rating)||rating<1||rating>5) fail('Note invalide : choisis de 1 à 5 étoiles.'); if(creatorId===user.id) fail('Tu ne peux pas noter ton propre profil.'); if(!db.prepare("SELECT 1 FROM scripts WHERE author_id=? AND visibility='community' AND approved=1").get(creatorId)) fail('Profil de créateur introuvable.'); db.prepare('INSERT INTO creator_ratings(creator_id,rater_id,rating,created_at) VALUES(?,?,?,?) ON CONFLICT(creator_id,rater_id) DO UPDATE SET rating=excluded.rating,created_at=excluded.created_at').run(creatorId,user.id,rating,Date.now()); });
route('post', '/scripts/:id/rating', (req,user) => { const scriptId=Number(req.params.id), rating=Number((req.body||{}).rating); if(!Number.isSafeInteger(scriptId)||!Number.isInteger(rating)||rating<1||rating>5) fail('Note invalide : choisis de 1 à 5 étoiles.'); const script=db.prepare("SELECT author_id FROM scripts WHERE id=? AND visibility='community' AND approved=1").get(scriptId); if(!script) fail('Script public introuvable.'); if(script.author_id===user.id) fail('Tu ne peux pas noter ton propre script.'); db.prepare('INSERT INTO script_ratings(script_id,rater_id,rating,created_at) VALUES(?,?,?,?) ON CONFLICT(script_id,rater_id) DO UPDATE SET rating=excluded.rating,created_at=excluded.created_at').run(scriptId,user.id,rating,Date.now()); });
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
    credit: setting ? setting.value : '',
    appName: readSetting('app_name','Lunaria')
  };
});

// MODIFIER LE PROFIL
route('put', '/profile', (req, user) => {
  const body=req.body||{}, profile={...user,...body};
  checkName(profile.name); checkHandle(String(profile.handle||user.handle||''));
  if(profile.name.toLowerCase()==='owner' && user.role!=='owner') fail('Pseudo réservé.');
  for(const color of [profile.color1,profile.color2]) if(typeof color!=='string'||!/^#[0-9a-fA-F]{6}$/.test(color)) fail('Couleur invalide.');
  const avatar=checkProfileImage(profile.avatar,'Photo de profil');
  const banner=checkProfileImage(profile.banner,'Bannière');
  const duplicateName=db.prepare('SELECT 1 FROM users WHERE name=? COLLATE NOCASE AND id!=?').get(profile.name,user.id);
  if(duplicateName) fail('Pseudo déjà pris.');
  const duplicateHandle=db.prepare('SELECT 1 FROM users WHERE handle=? COLLATE NOCASE AND id!=?').get(profile.handle,user.id);
  if(duplicateHandle) fail('Identifiant @ déjà utilisé.');
  db.prepare('UPDATE users SET name=?,handle=?,bio=?,avatar=?,banner=?,color1=?,color2=?,background=? WHERE id=?')
    .run(profile.name,String(profile.handle).toLowerCase(),String(profile.bio||'').slice(0,190),avatar,banner,profile.color1,profile.color2,profile.background||'',user.id);
  const saved=db.prepare('SELECT id,name,handle,role,bio,avatar,banner,color1,color2,background FROM users WHERE id=?').get(user.id);
  if(!saved) fail('Le profil n’a pas pu être relu après son enregistrement.');
  return saved;
});

// Export de profil : uniquement les champs personnels, jamais les mots de passe,
// les sessions ou les jetons des bots.
route('get', '/profile/export', (req, user) => {
  const { name, handle, bio, avatar, banner, color1, color2, background } = user;
  return {
    format: 'lunaria-profile-v1',
    exportedAt: new Date().toISOString(),
    profile: { name, handle, bio, avatar, banner, color1, color2, background }
  };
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

  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  return openSession(user.id);
});

// OWNER : sauvegardes complètes et réglages globaux de Lunaria.
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
function getBackupTables() {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);
}
const SUPABASE_URL = 'https://zzobvavbaflmwxwdyfnz.supabase.co';
const SUPABASE_BACKUP_BUCKET = 'lunaria-private-backups';
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || '';
// DBByte REST API uses a scoped Bearer API key (not an S3 access/secret pair).
const DBBYTE_API_KEY = process.env.DBBYTE_ACCESS_KEY || '';
const DBBYTE_BUCKET = process.env.DBBYTE_BUCKET || 'lunaria-backups';
const DBBYTE_API_URL = 'https://api.dbbyte.com';
let remoteBackupReady = false;
let dbbyteBackupReady = false;
let lastDbbyteBackupAt = 0;
const DBBYTE_BACKUP_MIN_INTERVAL_MS = 10 * 60 * 1000;
function supabaseHeaders(extra={}) {
  const key=SUPABASE_KEY;
  if (!key || !(key.startsWith('sb_secret_') || (key.startsWith('eyJ') && key.split('.').length===3))) {
    throw new Error('SUPABASE_SECRET_KEY absente ou format de clé Supabase invalide.');
  }
  return { apikey:key, Authorization:'Bearer '+key, ...extra };
}
async function storageRequest(path, options={}) {
  const response=await fetch(SUPABASE_URL+'/storage/v1'+path,{...options,headers:supabaseHeaders(options.headers||{}),signal:AbortSignal.timeout(20000)});
  if(!response.ok) {
    const message=await response.text().catch(()=> '');
    throw new Error('Supabase Storage ('+response.status+'): '+message.slice(0,240));
  }
  return response;
}
function encryptBackup(snapshot) {
  const key=crypto.createHash('sha256').update(SUPABASE_KEY).digest();
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(snapshot),'utf8'),cipher.final()]);
  return Buffer.from(JSON.stringify({format:'lunaria-encrypted-v1',iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:encrypted.toString('base64')}));
}
function decryptBackup(payload) {
  const envelope=JSON.parse(payload.toString('utf8'));
  if(envelope.format!=='lunaria-encrypted-v1') throw new Error('Format de sauvegarde distante invalide.');
  const key=crypto.createHash('sha256').update(SUPABASE_KEY).digest();
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(envelope.iv,'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag,'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data,'base64')),decipher.final()]).toString('utf8'));
}
async function ensureBackupBucket() {
  if(remoteBackupReady) return;
  const bucketUrl=SUPABASE_URL+'/storage/v1/bucket/'+encodeURIComponent(SUPABASE_BACKUP_BUCKET);
  const check=async()=>fetch(bucketUrl,{headers:supabaseHeaders(),signal:AbortSignal.timeout(20000)});
  let existing=await check();
  if(existing.ok) {
    const bucket=await existing.json().catch(()=>null);
    if(bucket && bucket.public===true) throw new Error('Le stockage des sauvegardes doit rester privé.');
    remoteBackupReady=true;
    return;
  }
  if(existing.status!==404) {
    const message=await existing.text().catch(()=> '');
    throw new Error('Vérification du stockage Supabase impossible ('+existing.status+'): '+message.slice(0,200));
  }
  const created=await fetch(SUPABASE_URL+'/storage/v1/bucket',{method:'POST',headers:supabaseHeaders({'Content-Type':'application/json'}),body:JSON.stringify({id:SUPABASE_BACKUP_BUCKET,name:SUPABASE_BACKUP_BUCKET,public:false,file_size_limit:52428800}),signal:AbortSignal.timeout(20000)});
  if(!created.ok) {
    const message=await created.text().catch(()=> '');
    const alreadyExists=created.status===409 || /BucketAlreadyExists|resource already exists|duplicate/i.test(message);
    if(!alreadyExists) throw new Error('Création du stockage Supabase impossible ('+created.status+'): '+message.slice(0,240));
    existing=await check();
    if(!existing.ok) throw new Error('Le stockage Supabase existe mais reste inaccessible ('+existing.status+').');
    const bucket=await existing.json().catch(()=>null);
    if(bucket && bucket.public===true) throw new Error('Le stockage des sauvegardes doit rester privé.');
  }
  remoteBackupReady=true;
}
async function dbbyteRequest(path, options={}) {
  if(!DBBYTE_API_KEY || !/^dbk_[A-Za-z0-9_-]+$/.test(DBBYTE_API_KEY)) throw new Error('Clé API DBByte absente ou invalide.');
  if(!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(DBBYTE_BUCKET)) throw new Error('Nom de bucket DBByte invalide.');
  const response=await fetch(DBBYTE_API_URL+path,{...options,headers:{Authorization:'Bearer '+DBBYTE_API_KEY,...(options.headers||{})},signal:AbortSignal.timeout(20000)});
  if(!response.ok) {
    const message=await response.text().catch(()=> '');
    throw new Error('DBByte ('+response.status+'): '+message.slice(0,240));
  }
  return response;
}
async function listDbbyteBackups() {
  if(!DBBYTE_API_KEY) return [];
  const all=[]; let cursor=null;
  for(let page=0;page<20;page++) {
    const query=new URLSearchParams({limit:'1000'});
    if(cursor) query.set('cursor',cursor);
    const response=await dbbyteRequest('/storage/'+encodeURIComponent(DBBYTE_BUCKET)+'/list?'+query.toString());
    const payload=await response.json();
    if(!Array.isArray(payload.files)) throw new Error('Réponse de liste DBByte invalide.');
    dbbyteBackupReady=true;
    for(const item of payload.files) {
      const name=item.name||'';
      if(/^lunaria-full-\d{8}T\d{6}(?:\d{3})?Z\.json\.enc$/.test(name)) all.push({name,createdAt:item.updatedAt||item.createdAt||new Date().toISOString(),size:item.size||0,remote:true,providers:['dbbyte']});
    }
    cursor=payload.nextCursor||null;
    if(!cursor) break;
  }
  if(all.length) lastDbbyteBackupAt=all.reduce((latest,item)=>Math.max(latest,Date.parse(item.createdAt)||0),lastDbbyteBackupAt);
  return all;
}
async function listRemoteBackups(strict=false) {
  const results=await Promise.allSettled([
    SUPABASE_KEY ? (async()=>{
      await ensureBackupBucket();
      const response=await storageRequest('/object/list/'+SUPABASE_BACKUP_BUCKET,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefix:'',limit:100,offset:0,sortBy:{column:'created_at',order:'desc'}})});
      const items=await response.json(); remoteBackupReady=true;
      return items.filter(x=>/^lunaria-full-\d{8}T\d{6}(?:\d{3})?Z\.json\.enc$/.test(x.name||'')).map(x=>({name:x.name,createdAt:x.created_at||new Date().toISOString(),size:x.metadata?.size||0,remote:true,providers:['supabase']}));
    })() : Promise.resolve([]),
    listDbbyteBackups()
  ]);
  const errors=results.filter(x=>x.status==='rejected').map(x=>x.reason);
  for(const error of errors) console.error('[Lunaria] Fournisseur de sauvegarde distant indisponible:',error.message);
  const merged=new Map();
  for(const result of results) if(result.status==='fulfilled') for(const item of result.value) {
    const previous=merged.get(item.name);
    merged.set(item.name,previous?{...previous,providers:[...new Set([...(previous.providers||[]),...(item.providers||[])])],size:Math.max(previous.size||0,item.size||0)}:item);
  }
  if(strict && errors.length && merged.size===0) throw new Error('Aucun fournisseur distant ne permet de vérifier les sauvegardes : '+errors.map(e=>e.message).join(' | '));
  return [...merged.values()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}
async function uploadRemoteBackup(name,snapshot) {
  const objectName=name.endsWith('.json.enc')?name:name+'.enc';
  const encrypted=encryptBackup(snapshot);
  const dbbyteDue=!!DBBYTE_API_KEY && Date.now()-lastDbbyteBackupAt>=DBBYTE_BACKUP_MIN_INTERVAL_MS;
  const results=await Promise.allSettled([
    SUPABASE_KEY ? (async()=>{await ensureBackupBucket();await storageRequest('/object/'+SUPABASE_BACKUP_BUCKET+'/'+encodeURIComponent(objectName),{method:'POST',headers:{'Content-Type':'application/octet-stream','x-upsert':'true'},body:encrypted});return 'supabase';})() : Promise.reject(new Error('Clé Supabase absente')),
    dbbyteDue ? (async()=>{const form=new FormData();form.append('file',new Blob([encrypted],{type:'application/octet-stream'}),objectName);await dbbyteRequest('/storage/'+encodeURIComponent(DBBYTE_BUCKET)+'/upload?overwrite=true',{method:'POST',body:form});dbbyteBackupReady=true;return 'dbbyte';})() : Promise.resolve('dbbyte-skipped')
  ]);
  const succeeded=results.filter(x=>x.status==='fulfilled' && x.value!=='dbbyte-skipped').map(x=>x.value);
  const failed=results.filter(x=>x.status==='rejected').map(x=>x.reason.message);
  if(!succeeded.length) throw new Error(failed.join(' | ')||'Aucun fournisseur distant configuré.');
  return {succeeded,failed,dbbyteSkipped:!!DBBYTE_API_KEY && !dbbyteDue};
}
async function downloadRemoteBackup(name,preferredProvider=null) {
  const providers=preferredProvider?[preferredProvider]:['supabase','dbbyte'];
  const errors=[];
  for(const provider of providers) {
    try {
      let bytes;
      if(provider==='supabase' && SUPABASE_KEY) {
        const response=await storageRequest('/object/'+SUPABASE_BACKUP_BUCKET+'/'+encodeURIComponent(name));
        bytes=Buffer.from(await response.arrayBuffer());
      } else if(provider==='dbbyte' && DBBYTE_API_KEY) {
        const response=await dbbyteRequest('/storage/'+encodeURIComponent(DBBYTE_BUCKET)+'/download/'+encodeURIComponent(name));
        bytes=Buffer.from(await response.arrayBuffer());
      } else continue;
      return decryptBackup(bytes);
    } catch(error) { errors.push(provider+': '+error.message); }
  }
  throw new Error('Téléchargement distant impossible : '+errors.join(' | '));
}

let backupRunning = false;
function ownerOnly(user) { if (!user || user.role !== 'owner') fail('Réservé à l’Owner'); }
function readSetting(key, fallback) { const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? row.value : fallback; }
function safeReadSetting(key, fallback) { try { return readSetting(key,fallback); } catch { return fallback; } }
function writeSetting(key,value) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value); }
function listBackups() {
  fs.mkdirSync(BACKUP_DIR,{recursive:true});
  return fs.readdirSync(BACKUP_DIR).filter(name=>/^lunaria-full-\d{8}T\d{6}(?:\d{3})?Z\.json(?:\.enc)?$/.test(name)).map(name=>{const file=path.join(BACKUP_DIR,name),stat=fs.statSync(file);return {name,createdAt:stat.mtime.toISOString(),size:stat.size,encrypted:name.endsWith('.enc'),remote:false};}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}
function restoreSnapshot(snapshot) {
  if(!snapshot || !['lunaria-full-v1','lunaria-full-v2'].includes(snapshot.format)||!snapshot.tables||typeof snapshot.tables!=='object'||Array.isArray(snapshot.tables)) fail('Sauvegarde invalide.');
  const available=new Set(getBackupTables()), order=getBackupTables();
  for(const table of Object.keys(snapshot.tables)) if(!available.has(table)) fail('La sauvegarde contient une table inconnue : '+table);
  if(snapshot.format==='lunaria-full-v2') {
    if(!Array.isArray(snapshot.tableNames)||!snapshot.tableCounts||typeof snapshot.tableCounts!=='object') fail('Sauvegarde complète incomplète : inventaire absent.');
    const names=[...snapshot.tableNames];
    if(new Set(names).size!==names.length || names.length!==Object.keys(snapshot.tables).length) fail('Sauvegarde complète invalide : inventaire incohérent.');
    for(const table of names) {
      if(!available.has(table)||!Array.isArray(snapshot.tables[table])||snapshot.tableCounts[table]!==snapshot.tables[table].length) fail('Sauvegarde complète invalide pour la table '+String(table).slice(0,80)+'.');
    }
    for(const table of Object.keys(snapshot.tables)) if(!names.includes(table)) fail('Sauvegarde complète invalide : table absente de l’inventaire.');
  }
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(()=>{
      for(const table of [...order].reverse()) if(Array.isArray(snapshot.tables[table])) db.prepare('DELETE FROM "'+table+'"').run();
      for(const table of order) {
        const rows=snapshot.tables[table]; if(!Array.isArray(rows)) continue;
        const columns=db.prepare('PRAGMA table_info("'+table+'")').all().map(c=>c.name);
        for(const row of rows) {
          const keys=Object.keys(row).filter(k=>columns.includes(k)); if(!keys.length) continue;
          db.prepare('INSERT INTO "'+table+'" ('+keys.map(k=>'"'+k+'"').join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')').run(...keys.map(k=>row[k]));
        }
      }
      const violations=db.pragma('foreign_key_check');
      if(violations.length) throw new Error('La sauvegarde restaurée contient des relations invalides.');
    })();
  } finally { db.pragma('foreign_keys = ON'); }
}
async function createFullBackup(reason='manual') {
  if(backupRunning) return {ok:false,message:'Une sauvegarde est déjà en cours.'}; backupRunning=true;
  try {
    fs.mkdirSync(BACKUP_DIR,{recursive:true});
    if(!SUPABASE_KEY) throw new Error('Clé de chiffrement absente : aucune sauvegarde contenant des tokens ne sera écrite en clair.');
    writeSetting('expected_user_fingerprint', fingerprintUserRows(db.prepare('SELECT * FROM users').all()));
    const tables={}, tableNames=getBackupTables();
    db.transaction(()=>{for(const table of tableNames) tables[table]=db.prepare('SELECT * FROM "'+table+'"').all();})();
    const snapshot={format:'lunaria-full-v2',createdAt:new Date().toISOString(),reason,tableNames,tableCounts:Object.fromEntries(tableNames.map(table=>[table,tables[table].length])),tables};
    const stamp=new Date().toISOString().replace(/[-:]/g,'').replace(/\.(\d{3})Z$/,'$1Z'); const name='lunaria-full-'+stamp+'.json.enc';
    fs.writeFileSync(path.join(BACKUP_DIR,name),encryptBackup(snapshot),{mode:0o600,flag:'wx'});
    // Chiffre aussi les anciennes sauvegardes locales en clair avant de les conserver.
    for(const legacy of listBackups().filter(item=>item.name.endsWith('.json'))) {
      const legacyPath=path.join(BACKUP_DIR,legacy.name), encryptedPath=legacyPath+'.enc';
      try {
        const legacySnapshot=JSON.parse(fs.readFileSync(legacyPath,'utf8'));
        fs.writeFileSync(encryptedPath,encryptBackup(legacySnapshot),{mode:0o600,flag:'wx'});
        fs.unlinkSync(legacyPath);
      } catch(error) {
        console.error('[Lunaria] Migration d’une ancienne sauvegarde locale impossible:',legacy.name,error.message);
      }
    }
    const files=listBackups(); for(const old of files.slice(12)) fs.unlinkSync(path.join(BACKUP_DIR,old.name));
    let remote=false, remoteError='';
    try {
      const uploaded=await uploadRemoteBackup(name,snapshot);
      const verifiedProviders=[];
      for(const provider of uploaded.succeeded) {
        try {
          const verified=await downloadRemoteBackup(name,provider);
          if(verified.format!=='lunaria-full-v2'||verified.createdAt!==snapshot.createdAt||JSON.stringify(verified.tableCounts)!==JSON.stringify(snapshot.tableCounts)) throw new Error('Vérification de contenu incorrecte.');
          verifiedProviders.push(provider);
          if(provider==='dbbyte') lastDbbyteBackupAt=Date.now();
        } catch(error) { console.error('[Lunaria] Vérification DB distante échouée ('+provider+'):',error.message); }
      }
      if(!verifiedProviders.length) throw new Error('Aucune copie distante n’a pu être relue et vérifiée.');
      remote=true;
      if(uploaded.failed.length) remoteError=uploaded.failed.join(' | ');
      if(uploaded.dbbyteSkipped) console.log('[Lunaria] Copie DBByte différée pour respecter le quota gratuit ; la copie Supabase reste vérifiée.');
      console.log('[Lunaria] Sauvegarde distante vérifiée sur : '+verifiedProviders.join(', ')+'.');
    } catch(error) { remoteError=error.message; console.error('[Lunaria] Copie distante impossible:',remoteError); }
    if(remote) lastAutomaticBackup=Date.now();
    else lastAutomaticBackup=0;
    return {ok:true,name,createdAt:snapshot.createdAt,size:fs.statSync(path.join(BACKUP_DIR,name)).size,remote,remoteError,tableCount:tableNames.length,recordCount:Object.values(snapshot.tableCounts).reduce((sum,count)=>sum+count,0),includedTables:tableNames};
  } finally { backupRunning=false; }
}
async function restoreLatestBackup() {
  const local=listBackups()[0], remote=(await listRemoteBackups(!!SUPABASE_KEY))[0];
  const useRemote=remote && (!local || remote.createdAt>local.createdAt);
  if(useRemote) {
    const snapshot=await downloadRemoteBackup(remote.name);
    restoreSnapshot(snapshot);
    return {name:remote.name,createdAt:remote.createdAt,remote:true};
  }
  if(!local) fail('Aucune sauvegarde disponible.');
  const bytes=fs.readFileSync(path.join(BACKUP_DIR,local.name));
  const snapshot=local.name.endsWith('.enc')?decryptBackup(bytes):JSON.parse(bytes.toString('utf8'));
  restoreSnapshot(snapshot);
  return {name:local.name,createdAt:local.createdAt,remote:false};
}
async function listAllBackups() {
  const local=listBackups(), remote=await listRemoteBackups();
  const merged=new Map();
  for(const item of [...local,...remote]) merged.set(item.name,item);
  return [...merged.values()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}
function fingerprintUserRows(rows) {
  const ordered=[...(Array.isArray(rows)?rows:[])].sort((a,b)=>Number(a.id)-Number(b.id));
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}
function snapshotSetting(snapshot,key) {
  const row=Array.isArray(snapshot?.tables?.settings)?snapshot.tables.settings.find(item=>item.key===key):null;
  return row ? String(row.value??'') : '';
}
async function bootstrapRemoteBackup() {
  let restored=false;
  const recoveryNeeded=databaseHealth.status==='degraded';
  if(dbWasNew || recoveryNeeded) {
    if(!SUPABASE_KEY) throw new Error('Restauration impossible : clé de chiffrement des sauvegardes absente.');
    const remoteBackups=await listRemoteBackups(true);
    const expectedFingerprint=safeReadSetting('expected_user_fingerprint','');
    const lastMutationAt=Number(safeReadSetting('last_mutation_at','0'))||0;
    if(remoteBackups.length) {
      let selected=null, latestValid=null;
      // Une sauvegarde de démarrage vide ne doit jamais masquer une sauvegarde
      // antérieure qui contient encore des comptes. On essaie aussi les anciennes
      // copies si la plus récente est illisible ou incomplète.
      for(const item of remoteBackups) {
        try {
          const candidate=await downloadRemoteBackup(item.name);
          if(!candidate || !candidate.tables || !Array.isArray(candidate.tables.users)) {
            throw new Error('Inventaire des comptes absent');
          }
          const candidateCreatedAt=Date.parse(candidate.createdAt)||0;
          const candidateFingerprint=snapshotSetting(candidate,'expected_user_fingerprint');
          if(lastMutationAt && candidateCreatedAt<lastMutationAt) throw new Error('Sauvegarde antérieure à la dernière modification locale.');
          if(candidateFingerprint && candidateFingerprint!==fingerprintUserRows(candidate.tables.users)) throw new Error('Empreinte des comptes de la sauvegarde invalide.');
          if(expectedFingerprint && candidateFingerprint && candidateFingerprint!==expectedFingerprint) throw new Error('Sauvegarde ne correspondant pas au dernier état local connu.');
          if(!latestValid) latestValid={item,snapshot:candidate};
          if(candidate.tables.users.length>0) {
            selected={item,snapshot:candidate};
            break;
          }
        } catch(error) {
          console.error('[Lunaria] Sauvegarde ignorée pendant la récupération :',item.name,error.message);
        }
      }
      selected=selected || (!recoveryNeeded ? latestValid : null);
      if(!selected) throw new Error(recoveryNeeded
        ? 'Base SQLite incohérente et aucune sauvegarde distante vérifiable contenant des comptes : arrêt sans écraser les données.'
        : 'Aucune sauvegarde distante vérifiable : la base vide est conservée sans écraser les sauvegardes.');
      restoreSnapshot(selected.snapshot);
      const verified=checkDatabaseIntegrity();
      if(verified.status!=='ok') throw new Error('La restauration a été effectuée mais le contrôle SQLite reste en échec.');
      restored=true;
      console.log('[Lunaria] Données restaurées depuis '+selected.item.name+
        (selected.item.name!==remoteBackups[0].name?' (ancienne sauvegarde non vide choisie pour préserver les comptes).':'.'));
    } else if(recoveryNeeded) throw new Error('Base SQLite incohérente et aucune sauvegarde distante disponible : arrêt pour protéger les données.');
    else console.log('[Lunaria] Nouvelle installation : aucune sauvegarde distante antérieure.');
  }
  const backup=await createFullBackup(restored?'post-restore-startup':'startup');
  if(dbWasNew && !backup.remote) throw new Error('La base est neuve mais la sauvegarde distante a échoué : '+(backup.remoteError||backup.message||'erreur inconnue'));
  if(backup.remote) console.log('[Lunaria] Sauvegarde de démarrage vérifiée sur un ou plusieurs stockages distants.');
  else if(SUPABASE_KEY) console.error('[Lunaria] Sauvegarde de démarrage uniquement locale:',backup.remoteError);
  lastAutomaticBackup=Date.now();
  return restored;
}
let recoveryRunning=false;
async function recoverDatabaseFromRemoteBackup() {
  if(recoveryRunning || databaseHealth.status!=='degraded') return false;
  recoveryRunning=true;
  try {
    const expectedFingerprint=safeReadSetting('expected_user_fingerprint','');
    const lastMutationAt=Number(safeReadSetting('last_mutation_at','0'))||0;
    const backups=await listRemoteBackups(true);
    for(const item of backups) {
      try {
        const candidate=await downloadRemoteBackup(item.name);
        if(!candidate || !Array.isArray(candidate.tables?.users)) continue;
        const createdAt=Date.parse(candidate.createdAt)||0;
        const candidateFingerprint=snapshotSetting(candidate,'expected_user_fingerprint');
        if(lastMutationAt && createdAt<lastMutationAt) continue;
        if(!candidate.tables.users.length) continue;
        if(candidateFingerprint && candidateFingerprint!==fingerprintUserRows(candidate.tables.users)) continue;
        if(expectedFingerprint && candidateFingerprint && candidateFingerprint!==expectedFingerprint) continue;
        restoreSnapshot(candidate);
        const verified=checkDatabaseIntegrity();
        if(verified.status==='ok') {
          botsModule.reconnectStoredBots();
          lastAutomaticBackup=Date.now();
          console.log('[Lunaria] Récupération automatique réussie depuis '+item.name+'.');
          return true;
        }
      } catch(error) {
        console.error('[Lunaria] Sauvegarde de récupération ignorée :',item.name,String(error.message).slice(0,180));
      }
    }
    console.error('[Lunaria] Récupération automatique impossible : aucune sauvegarde récente et cohérente.');
    return false;
  } catch(error) {
    console.error('[Lunaria] Récupération distante indisponible :',String(error.message).slice(0,180));
    return false;
  } finally { recoveryRunning=false; }
}
route('get','/branding',(req,user)=>({name:readSetting('app_name','Lunaria'),background:readSetting('app_background',''),icon:'/branding/icon'}));
route('get','/owner/system-controls',(req,user)=>{ownerOnly(user);return {lockApp:readSetting('app_locked','false')==='true',lockBots:readSetting('bots_locked','false')==='true',lockTokens:readSetting('tokens_locked','false')==='true'};});
route('put','/owner/system-controls',(req,user)=>{ownerOnly(user);const b=req.body||{};writeSetting('app_locked',b.lockApp?'true':'false');writeSetting('bots_locked',b.lockBots?'true':'false');writeSetting('tokens_locked',b.lockTokens?'true':'false');if(b.lockBots){for(const slot of db.prepare('SELECT user_id,slot FROM bot_slots').all())botsModule.stop(slot.user_id,slot.slot);}return {ok:true};});
route('get','/owner/publications',(req,user)=>{ownerOnly(user);return db.prepare("SELECT s.id,s.title,s.description,s.approved,s.visibility,s.created_at,u.name AS author FROM scripts s JOIN users u ON u.id=s.author_id WHERE s.visibility='community' ORDER BY s.approved ASC,s.id DESC").all();});
route('put','/owner/publications/:id',(req,user)=>{ownerOnly(user);const id=Number(req.params.id),approved=!!(req.body||{}).approved;if(!db.prepare("SELECT id FROM scripts WHERE id=? AND visibility='community'").get(id))fail('Publication introuvable.');db.prepare('UPDATE scripts SET approved=? WHERE id=?').run(approved?1:0,id);return {ok:true};});
route('get','/owner/console',async (req,user)=>{ownerOnly(user);const backups=await listAllBackups();return {branding:{name:readSetting('app_name','Lunaria'),background:readSetting('app_background',''),icon:readSetting('app_icon','')},protection:{antiRaid:readSetting('anti_raid','true')==='true',antiBot:readSetting('anti_bot','true')==='true',joinLimit:Number(readSetting('raid_join_limit','8'))||8,windowSeconds:Number(readSetting('raid_window_seconds','20'))||20},backups,intervalHours:Number(readSetting('backup_interval_hours','0.0833333333'))||1,storage:{supabase:remoteBackupReady,dbbyte:dbbyteBackupReady},databaseHealth};});
route('put','/owner/console',(req,user)=>{ownerOnly(user);const b=req.body||{},brand=b.branding||{},p=b.protection||{};const name=String(brand.name||'Lunaria').trim().slice(0,32);if(!name)fail('Nom invalide.');
  const image=v=>{if(!v)return '';if(typeof v!=='string'||v.length>3800000||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(v))fail('Image invalide ou trop volumineuse.');return v;};
  const interval=Number(b.intervalHours);if(!([1,6,12,24].includes(interval)||Math.abs(interval-1/12)<0.00001))fail('Fréquence invalide.');
  writeSetting('app_name',name);writeSetting('app_background',image(brand.background));writeSetting('app_icon',image(brand.icon));
  writeSetting('anti_raid',p.antiRaid?'true':'false');writeSetting('anti_bot',p.antiBot?'true':'false');writeSetting('raid_join_limit',String(Math.max(3,Math.min(30,Number(p.joinLimit)||8))));writeSetting('raid_window_seconds',String(Math.max(5,Math.min(120,Number(p.windowSeconds)||20))));writeSetting('backup_interval_hours',String(interval));return {ok:true};
});
route('post','/owner/backups',(req,user)=>{ownerOnly(user);return createFullBackup('manual');});
route('post','/owner/backups/restore-latest',async (req,user)=>{ownerOnly(user);return {ok:true,...await restoreLatestBackup(),relogin:true};});
function checkDatabaseIntegrity() {
  try {
    const quick=db.pragma('quick_check');
    const foreignKeys=db.pragma('foreign_key_check');
    const errors=[];
    for(const row of quick) for(const value of Object.values(row)) if(value!=='ok') errors.push(String(value));
    if(foreignKeys.length) errors.push('Relations de clés étrangères invalides : '+foreignKeys.length);
    const userRows=db.prepare('SELECT * FROM users ORDER BY id').all();
    const userCount=userRows.length;
    const expectedFingerprint=safeReadSetting('expected_user_fingerprint','');
    if(expectedFingerprint && expectedFingerprint!==fingerprintUserRows(userRows)) errors.push('Empreinte des comptes incohérente');
    databaseHealth={status:errors.length?'degraded':'ok',checkedAt:new Date().toISOString(),errors:errors.slice(0,5),userCount};
    if(errors.length) console.error('[Lunaria] Contrôle SQLite : base dégradée. Modifications bloquées.');
  } catch(error) {
    databaseHealth={status:'degraded',checkedAt:new Date().toISOString(),errors:['Contrôle SQLite impossible : '+String(error.message).slice(0,160)],userCount:null};
    console.error('[Lunaria] Contrôle SQLite impossible :',String(error.message).slice(0,160));
  }
  return databaseHealth;
}
checkDatabaseIntegrity();
setInterval(async ()=>{
  checkDatabaseIntegrity();
  if(databaseHealth.status==='degraded') await recoverDatabaseFromRemoteBackup();
},60000).unref?.();
let lastAutomaticBackup=(()=>{const latest=listBackups()[0];return latest?Date.parse(latest.createdAt):0;})();
setInterval(async ()=>{try{const interval=(Number(readSetting('backup_interval_hours','0.0833333333'))||0.0833333333)*3600000;if(Date.now()-lastAutomaticBackup>=interval){const r=await createFullBackup('automatic');if(r.ok && r.remote)lastAutomaticBackup=Date.now();else lastAutomaticBackup=0;}}catch(e){lastAutomaticBackup=0;console.error('[Lunaria] Sauvegarde auto échouée:',e.message);}},60000).unref?.();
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
  const databasePath=process.env.DB_PATH || path.join(__dirname,'lunaria.db');
  res.status(databaseHealth.status==='degraded'?503:200).json({
    ok: databaseHealth.status !== 'degraded',
    service: 'lunaria',
    database: 'sqlite',
    databaseHealth,
    storage: process.env.DB_PATH ? 'configured' : 'ephemeral-local',
    remoteBackups: !!SUPABASE_KEY,
    remoteBackupProviders: [SUPABASE_KEY ? 'supabase' : null, DBBYTE_API_KEY ? 'dbbyte' : null].filter(Boolean),
    backupEncryption: !!SUPABASE_KEY,
    databaseFilePresent: fs.existsSync(databasePath)
  });
});

// EXPLORATEUR DE DÉPÔTS GITHUB (lecture seule), avec jeton facultatif.
function githubHeaders() {
  const headers={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App'};
  if(process.env.GITHUB_TOKEN) headers.Authorization='Bearer '+process.env.GITHUB_TOKEN;
  return headers;
}
function githubRequestError(response, action) {
  if(response.status===403) {
    if(response.headers.get('x-ratelimit-remaining')==='0') fail('Limite de requêtes GitHub atteinte. Ajoute GITHUB_TOKEN dans les variables Render avec un accès de lecture, puis réessaie.',503);
    fail('GitHub a refusé la requête (403). Vérifie que le dépôt est public ou que GITHUB_TOKEN autorise sa lecture.',403);
  }
  if(response.status===404) fail('Dépôt, dossier ou fichier introuvable (ou accès privé non autorisé).',404);
  fail('Impossible de '+action+' sur GitHub ('+response.status+').',502);
}
function githubPart(value, label) {
  const clean = String(value || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(clean) || clean === '.' || clean === '..') fail(label + ' invalide');
  return clean;
}
route('get', '/github/:owner/:repo', async (req) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const response = await fetch('https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName), {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) githubRequestError(response,'récupérer les informations du dépôt');
  const data = await response.json();
  return { name:data.full_name, description:data.description || '', defaultBranch:data.default_branch, htmlUrl:data.html_url, private:data.private, stars:data.stargazers_count, updatedAt:data.updated_at };
});
route('get', '/github/:owner/:repo/files', async (req) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const branch = githubPart(req.query.ref || 'HEAD', 'Branche');
  const pathValue = String(req.query.path || '').replace(/^\/+|\/+$/g, '');
  if (pathValue.split('/').some(part => part === '..')) fail('Chemin invalide');
  const endpoint = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName) + '/contents/' + pathValue.split('/').filter(Boolean).map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(branch);
  const response = await fetch(endpoint, { headers:githubHeaders(), signal:AbortSignal.timeout(10000) });
  if (!response.ok) githubRequestError(response,'lister les fichiers du dépôt');
  const data = await response.json();
  const items = Array.isArray(data) ? data : [data];
  return { items:items.map(item=>({name:item.name,path:item.path,type:item.type,size:item.size,htmlUrl:item.html_url,downloadUrl:item.download_url})) };
});
route('get', '/github/:owner/:repo/read', async (req) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const filePath = String(req.query.path || '');
  if (!filePath || filePath.length > 500 || filePath.split('/').some(part => !part || part === '..')) fail('Chemin de fichier invalide');
  const endpoint = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName) + '/contents/' + filePath.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(githubPart(req.query.ref || 'HEAD', 'Branche'));
  const response = await fetch(endpoint, { headers:githubHeaders(), signal:AbortSignal.timeout(10000) });
  if (!response.ok) githubRequestError(response,'lire le fichier du dépôt');
  const data=await response.json();
  if (Array.isArray(data) || data.type !== 'file' || data.size > 200000) fail('Ce fichier ne peut pas être affiché (limite 200 Ko)');
  return { name:data.name, path:data.path, encoding:data.encoding, content:data.encoding === 'base64' ? Buffer.from(data.content.replace(/\\n/g,''),'base64').toString('utf8') : data.content, htmlUrl:data.html_url };
});

// ROUTES DES BOTS
const botsModule = require('./bots');
botsModule(app, route);

// FICHIERS PUBLICS
const publicFiles = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/style.css': 'style.css',
  '/app.js': 'app.js',
  '/icon.jpg': 'icon.jpg',
  '/assets/lunaria_icon.jpg': 'assets/lunaria_icon.jpg',
  '/1797862626693.jpg': '1797862626693.jpg',
  '/manifest.json': 'manifest.json',
  '/sw.js': 'sw.js'
};

app.get('/branding/icon',(req,res)=>{const data=readSetting('app_icon','');const m=data.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/);if(!m)return res.sendFile(path.join(__dirname,'assets/lunaria_icon.jpg'));res.type(m[1]).send(Buffer.from(m[2],'base64'));});
app.get('/manifest.json',(req,res)=>{const name=readSetting('app_name','Lunaria');res.json({id:'/',name,short_name:name,description:'Ton espace bots et scripts Discord.',lang:'fr',start_url:'/',scope:'/',display:'standalone',orientation:'portrait',background_color:'#191626',theme_color:'#191626',icons:[{src:'/assets/lunaria_icon.jpg',sizes:'512x512',purpose:'any maskable'}]});});
app.get(Object.keys(publicFiles).filter(p=>p!=='/manifest.json'), (req, res, next) => {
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
bootstrapRemoteBackup().then(restored => {
  checkDatabaseIntegrity();
  if(databaseHealth.status==='degraded') throw new Error('Le contrôle SQLite a détecté une incohérence. Le serveur reste arrêté pour protéger les données.');
  if(restored) botsModule.reconnectStoredBots();
  app.listen(PORT, '0.0.0.0', () => console.log(`Lunaria écoute sur le port ${PORT}`));
}).catch(error => {
  console.error('[Lunaria] Démarrage suspendu pour protéger les données :',error.message);
  process.exit(1);
});
