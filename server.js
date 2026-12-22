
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

function fail(message) {
  throw new Error(message);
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
      if (!open && user && readSetting('app_locked','false')==='true' && user.role!=='owner' && routePath!=='/logout') {
        return res.status(423).json({ error: 'Lunaria est en mode maintenance. Seul l’Owner peut accéder à l’application pour le moment.' });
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
let remoteBackupReady = false;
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
async function listRemoteBackups(strict=false) {
  try {
    await ensureBackupBucket();
    const response=await storageRequest('/object/list/'+SUPABASE_BACKUP_BUCKET,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefix:'',limit:100,offset:0,sortBy:{column:'created_at',order:'desc'}})});
    const items=await response.json();
    remoteBackupReady=true;
    return items.filter(x=>/^lunaria-full-\d{8}T\d{6}Z\.json\.enc$/.test(x.name||'')).map(x=>({name:x.name,createdAt:x.created_at||new Date().toISOString(),size:x.metadata?.size||0,remote:true})).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  } catch(error) {
    console.error('[Lunaria] Sauvegardes Supabase indisponibles:',error.message);
    if(strict) throw error;
    return [];
  }
}
async function uploadRemoteBackup(name,snapshot) {
  await ensureBackupBucket();
  await storageRequest('/object/'+SUPABASE_BACKUP_BUCKET+'/'+encodeURIComponent(name.endsWith('.json.enc')?name:name+'.enc'),{method:'POST',headers:{'Content-Type':'application/octet-stream','x-upsert':'true'},body:encryptBackup(snapshot)});
}
async function downloadRemoteBackup(name) {
  const response=await storageRequest('/object/'+SUPABASE_BACKUP_BUCKET+'/'+encodeURIComponent(name));
  return decryptBackup(Buffer.from(await response.arrayBuffer()));
}

let backupRunning = false;
function ownerOnly(user) { if (!user || user.role !== 'owner') fail('Réservé à l’Owner'); }
function readSetting(key, fallback) { const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? row.value : fallback; }
function writeSetting(key,value) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value); }
function listBackups() {
  fs.mkdirSync(BACKUP_DIR,{recursive:true});
  return fs.readdirSync(BACKUP_DIR).filter(name=>/^lunaria-full-\d{8}T\d{6}Z\.json(?:\.enc)?$/.test(name)).map(name=>{const file=path.join(BACKUP_DIR,name),stat=fs.statSync(file);return {name,createdAt:stat.mtime.toISOString(),size:stat.size,encrypted:name.endsWith('.enc'),remote:false};}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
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
    })();
  } finally { db.pragma('foreign_keys = ON'); }
}
async function createFullBackup(reason='manual') {
  if(backupRunning) return {ok:false,message:'Une sauvegarde est déjà en cours.'}; backupRunning=true;
  try {
    fs.mkdirSync(BACKUP_DIR,{recursive:true});
    if(!SUPABASE_KEY) throw new Error('Clé de chiffrement absente : aucune sauvegarde contenant des tokens ne sera écrite en clair.');
    const tables={}, tableNames=getBackupTables();
    db.transaction(()=>{for(const table of tableNames) tables[table]=db.prepare('SELECT * FROM "'+table+'"').all();})();
    const snapshot={format:'lunaria-full-v2',createdAt:new Date().toISOString(),reason,tableNames,tableCounts:Object.fromEntries(tableNames.map(table=>[table,tables[table].length])),tables};
    const stamp=new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z'); const name='lunaria-full-'+stamp+'.json.enc';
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
      await uploadRemoteBackup(name,snapshot);
      const verified=await downloadRemoteBackup(name);
      if(verified.format!=='lunaria-full-v2'||verified.createdAt!==snapshot.createdAt||JSON.stringify(verified.tableCounts)!==JSON.stringify(snapshot.tableCounts)) throw new Error('La vérification de la sauvegarde distante a échoué.');
      remote=true;
    } catch(error) { remoteError=error.message; console.error('[Lunaria] Copie distante impossible:',remoteError); }
    lastAutomaticBackup=Date.now();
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
async function bootstrapRemoteBackup() {
  let restored=false;
  if(dbWasNew) {
    if(!SUPABASE_KEY) throw new Error('Base SQLite neuve et clé de sauvegarde Supabase absente : restauration impossible.');
    const remoteBackups=await listRemoteBackups(true);
    if(remoteBackups.length) {
      const snapshot=await downloadRemoteBackup(remoteBackups[0].name);
      restoreSnapshot(snapshot); restored=true;
      console.log('[Lunaria] Données et sessions restaurées depuis la dernière sauvegarde Supabase chiffrée.');
    } else console.log('[Lunaria] Nouvelle installation : aucune sauvegarde distante antérieure.');
  }
  const backup=await createFullBackup(restored?'post-restore-startup':'startup');
  if(dbWasNew && !backup.remote) throw new Error('La base est neuve mais la sauvegarde distante a échoué : '+(backup.remoteError||backup.message||'erreur inconnue'));
  if(backup.remote) console.log('[Lunaria] Sauvegarde de démarrage confirmée dans Supabase.');
  else if(SUPABASE_KEY) console.error('[Lunaria] Sauvegarde de démarrage uniquement locale:',backup.remoteError);
  lastAutomaticBackup=Date.now();
  return restored;
}
route('get','/branding',(req,user)=>({name:readSetting('app_name','Lunaria'),background:readSetting('app_background',''),icon:'/branding/icon'}));
route('get','/owner/system-controls',(req,user)=>{ownerOnly(user);return {lockApp:readSetting('app_locked','false')==='true',lockBots:readSetting('bots_locked','false')==='true',lockTokens:readSetting('tokens_locked','false')==='true'};});
route('put','/owner/system-controls',(req,user)=>{ownerOnly(user);const b=req.body||{};writeSetting('app_locked',b.lockApp?'true':'false');writeSetting('bots_locked',b.lockBots?'true':'false');writeSetting('tokens_locked',b.lockTokens?'true':'false');if(b.lockBots){for(const slot of db.prepare('SELECT user_id,slot FROM bot_slots').all())botsModule.stop(slot.user_id,slot.slot);}return {ok:true};});
route('get','/owner/publications',(req,user)=>{ownerOnly(user);return db.prepare("SELECT s.id,s.title,s.description,s.approved,s.visibility,s.created_at,u.name AS author FROM scripts s JOIN users u ON u.id=s.author_id WHERE s.visibility='community' ORDER BY s.approved ASC,s.id DESC").all();});
route('put','/owner/publications/:id',(req,user)=>{ownerOnly(user);const id=Number(req.params.id),approved=!!(req.body||{}).approved;if(!db.prepare("SELECT id FROM scripts WHERE id=? AND visibility='community'").get(id))fail('Publication introuvable.');db.prepare('UPDATE scripts SET approved=? WHERE id=?').run(approved?1:0,id);return {ok:true};});
route('get','/owner/console',async (req,user)=>{ownerOnly(user);const backups=await listAllBackups();return {branding:{name:readSetting('app_name','Lunaria'),background:readSetting('app_background',''),icon:readSetting('app_icon','')},protection:{antiRaid:readSetting('anti_raid','true')==='true',antiBot:readSetting('anti_bot','true')==='true',joinLimit:Number(readSetting('raid_join_limit','8'))||8,windowSeconds:Number(readSetting('raid_window_seconds','20'))||20},backups,intervalHours:Number(readSetting('backup_interval_hours','1'))||1,storage:remoteBackupReady?'supabase':'unavailable'};});
route('put','/owner/console',(req,user)=>{ownerOnly(user);const b=req.body||{},brand=b.branding||{},p=b.protection||{};const name=String(brand.name||'Lunaria').trim().slice(0,32);if(!name)fail('Nom invalide.');
  const image=v=>{if(!v)return '';if(typeof v!=='string'||v.length>3800000||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(v))fail('Image invalide ou trop volumineuse.');return v;};
  const interval=Number(b.intervalHours);if(![1,6,12,24].includes(interval))fail('Fréquence invalide.');
  writeSetting('app_name',name);writeSetting('app_background',image(brand.background));writeSetting('app_icon',image(brand.icon));
  writeSetting('anti_raid',p.antiRaid?'true':'false');writeSetting('anti_bot',p.antiBot?'true':'false');writeSetting('raid_join_limit',String(Math.max(3,Math.min(30,Number(p.joinLimit)||8))));writeSetting('raid_window_seconds',String(Math.max(5,Math.min(120,Number(p.windowSeconds)||20))));writeSetting('backup_interval_hours',String(interval));return {ok:true};
});
route('post','/owner/backups',(req,user)=>{ownerOnly(user);return createFullBackup('manual');});
route('post','/owner/backups/restore-latest',async (req,user)=>{ownerOnly(user);return {ok:true,...await restoreLatestBackup(),relogin:true};});
let lastAutomaticBackup=(()=>{const latest=listBackups()[0];return latest?Date.parse(latest.createdAt):0;})();
setInterval(async ()=>{try{const interval=(Number(readSetting('backup_interval_hours','1'))||1)*3600000;if(Date.now()-lastAutomaticBackup>=interval){const r=await createFullBackup('automatic');if(r.ok)lastAutomaticBackup=Date.now();}}catch(e){console.error('[Lunaria] Sauvegarde auto échouée:',e.message);}},60000).unref?.();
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
  res.json({
    ok: true,
    service: 'lunaria',
    database: 'sqlite',
    storage: process.env.DB_PATH ? 'configured' : 'ephemeral-local',
    remoteBackups: !!SUPABASE_KEY,
    backupEncryption: !!SUPABASE_KEY,
    databaseFilePresent: fs.existsSync(databasePath)
  });
});

// Connexion GitHub et opérations sur les fichiers du dépôt.
const githubCipherKey = crypto.scryptSync(process.env.SECRET || 'lunaria-local-secret', 'lunaria-github-token-v1', 32);
function encryptGithubToken(token) {
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',githubCipherKey,iv);
  const encrypted=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),encrypted].map(v=>v.toString('base64')).join('.');
}
function decryptGithubToken(value) {
  const [iv,tag,data]=String(value||'').split('.').map(v=>Buffer.from(v,'base64'));
  if(!iv||!tag||!data) throw new Error('Connexion GitHub invalide.');
  const decipher=crypto.createDecipheriv('aes-256-gcm',githubCipherKey,iv); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
}

function githubBranch(value,label='Branche') {
  const clean=String(value||'').trim();
  if(!/^[A-Za-z0-9._/-]{1,120}$/.test(clean)||clean.startsWith('/')||clean.endsWith('/')||clean.includes('..')||clean.includes('//')) fail(label+' invalide');
  return clean;
}

function githubHeaders(userId) {
  const row=db.prepare('SELECT token_encrypted FROM github_connections WHERE user_id=?').get(userId);
  const headers={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App'};
  if(row) headers.Authorization='Bearer '+decryptGithubToken(row.token_encrypted);
  return headers;
}
async function githubRequest(userId, endpoint, options={}) {
  const response=await fetch('https://api.github.com'+endpoint,{...options,headers:{...githubHeaders(userId),...(options.headers||{})},signal:AbortSignal.timeout(15000)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok) {
    const message=response.status===401?'Jeton GitHub invalide ou expiré.':response.status===403?'GitHub a refusé cette opération : vérifie les permissions Contents du jeton et les limites API.':response.status===404?'Dépôt ou fichier introuvable (ou accès insuffisant).':response.status===409?'Conflit Git : recharge le fichier avant de réessayer.':'GitHub indisponible ('+response.status+').';
    fail(message);
  }
  return data;
}
route('get','/github/connection',(req,user)=>{
  const row=db.prepare('SELECT github_login,updated_at FROM github_connections WHERE user_id=?').get(user.id);
  return {connected:!!row,login:row?.github_login||'',updatedAt:row?.updated_at||null};
});
route('post','/github/connection',async(req,user)=>{
  const token=String(req.body?.token||'').trim();
  if(!token||token.length>500) fail('Jeton GitHub manquant ou invalide.');
  const response=await fetch('https://api.github.com/user',{headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App',Authorization:'Bearer '+token},signal:AbortSignal.timeout(12000)});
  const profile=await response.json().catch(()=>({}));
  if(!response.ok||!profile.login) fail('Impossible de vérifier ce jeton GitHub.');
  const now=Date.now();
  db.prepare('INSERT INTO github_connections(user_id,token_encrypted,github_login,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET token_encrypted=excluded.token_encrypted,github_login=excluded.github_login,updated_at=excluded.updated_at').run(user.id,encryptGithubToken(token),String(profile.login).slice(0,100),now,now);
  return {connected:true,login:profile.login,updatedAt:now};
});
route('delete','/github/connection',(req,user)=>{db.prepare('DELETE FROM github_connections WHERE user_id=?').run(user.id);return {connected:false};});

// EXPLORATEUR DE DÉPÔTS GITHUB PUBLICS (lecture seule)
function githubPart(value, label) {
  const clean = String(value || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(clean) || clean === '.' || clean === '..') fail(label + ' invalide');
  return clean;
}
route('get', '/github/:owner/:repo', async (req,user) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const data = await githubRequest(user.id,'/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName));
  return { name:data.full_name, description:data.description || '', defaultBranch:data.default_branch, htmlUrl:data.html_url, private:data.private, stars:data.stargazers_count, updatedAt:data.updated_at };
});
route('get', '/github/:owner/:repo/files', async (req,user) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const branch = githubBranch(req.query.ref || 'HEAD');
  const pathValue = String(req.query.path || '').replace(/^\/+|\/+$/g, '');
  if (pathValue.split('/').some(part => part === '..')) fail('Chemin invalide');
  const endpoint = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName) + '/contents/' + pathValue.split('/').filter(Boolean).map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(branch);
  const data = await githubRequest(user.id,endpoint.replace('https://api.github.com',''));
  const items = Array.isArray(data) ? data : [data];
  return { items:items.map(item=>({name:item.name,path:item.path,type:item.type,size:item.size,htmlUrl:item.html_url,downloadUrl:item.download_url})) };
});
route('get', '/github/:owner/:repo/read', async (req,user) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const filePath = String(req.query.path || '');
  if (!filePath || filePath.length > 500 || filePath.split('/').some(part => !part || part === '..')) fail('Chemin de fichier invalide');
  const endpoint = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName) + '/contents/' + filePath.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(githubBranch(req.query.ref || 'HEAD'));
  const data=await githubRequest(user.id,endpoint.replace('https://api.github.com',''));
  if (Array.isArray(data) || data.type !== 'file' || data.size > 200000 || data.encoding !== 'base64' || typeof data.content !== 'string') fail('Ce fichier ne peut pas être affiché : fichier texte requis, 200 Ko maximum.');
  return { name:data.name, path:data.path, sha:data.sha, encoding:data.encoding, content:data.encoding === 'base64' ? Buffer.from(data.content.replace(/\\n/g,''),'base64').toString('utf8') : data.content, htmlUrl:data.html_url };
});
route('post','/github/:owner/:repo/file',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const filePath=String(req.body?.path||'').replace(/^\/+|\/+$/g,'');
  const content=String(req.body?.content??''), branch=githubBranch(req.body?.branch||'main'), message=String(req.body?.message||'Mise à jour depuis Lunaria').slice(0,200);
  if(!filePath||filePath.length>500||filePath.split('/').some(p=>!p||p==='..')) fail('Chemin de fichier invalide.');
  if(content.length>200000) fail('Fichier trop volumineux : limite de 200 Ko.');
  const base='/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/contents/'+filePath.split('/').map(encodeURIComponent).join('/');
  const payload={message,content:Buffer.from(content,'utf8').toString('base64'),branch};
  if(req.body?.sha) payload.sha=String(req.body.sha);
  const data=await githubRequest(user.id,base,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  return {ok:true,path:data.content?.path||filePath,sha:data.content?.sha||'',commitSha:data.commit?.sha||'',htmlUrl:data.content?.html_url||''};
});
route('delete','/github/:owner/:repo/file',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const filePath=String(req.body?.path||''), sha=String(req.body?.sha||''), branch=githubBranch(req.body?.branch||'main');
  if(!filePath||filePath.length>500||filePath.split('/').some(p=>!p||p==='..')||!/^([a-f0-9]{40})$/i.test(sha)) fail('Fichier ou SHA invalide.');
  const endpoint='/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/contents/'+filePath.split('/').map(encodeURIComponent).join('/');
  const data=await githubRequest(user.id,endpoint,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'Suppression depuis Lunaria : '+filePath,sha,branch})});
  return {ok:true,commitSha:data.commit?.sha||''};
});


route('get','/github/:owner/:repo/branches',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const data=await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/branches?per_page=100');
  return {branches:(Array.isArray(data)?data:[]).map(item=>({name:item.name,sha:item.commit?.sha||''}))};
});
route('get','/github/:owner/:repo/commits',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt'), branchName=githubBranch(req.query.branch||'main');
  const data=await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/commits?sha='+encodeURIComponent(branchName)+'&per_page=20');
  return {commits:(Array.isArray(data)?data:[]).map(item=>({sha:item.sha,message:item.commit?.message||'',author:item.commit?.author?.name||item.author?.login||'Auteur inconnu',date:item.commit?.author?.date||'',url:item.html_url}))};
});
route('get','/github/:owner/:repo/pulls',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const data=await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/pulls?state=open&per_page=50');
  return {pulls:(Array.isArray(data)?data:[]).map(item=>({number:item.number,title:item.title,head:item.head?.ref||'',base:item.base?.ref||'',url:item.html_url}))};
});
route('post','/github/:owner/:repo/pulls',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const title=String(req.body?.title||'').trim().slice(0,200), head=githubBranch(req.body?.head,'Branche source'), base=githubBranch(req.body?.base,'Branche cible'), body=String(req.body?.body||'').slice(0,5000);
  if(!title||head===base) fail('Titre requis et branches source/cible différentes.');
  const data=await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/pulls',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title,head,base,body})});
  return {number:data.number,title:data.title,url:data.html_url,state:data.state};
});
route('post','/github/:owner/:repo/branches',async(req,user)=>{
  const owner=githubPart(req.params.owner,'Propriétaire'), repoName=githubPart(req.params.repo.replace(/\.git$/i,''),'Dépôt');
  const name=String(req.body?.name||'').trim(), base=githubBranch(req.body?.base||'main','Branche de base');
  if(!/^[A-Za-z0-9._/-]{1,120}$/.test(name)||name.startsWith('/')||name.endsWith('/')||name.includes('..')||name.includes('//')) fail('Nom de branche invalide.');
  const baseRef=await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/git/ref/heads/'+base.split('/').map(encodeURIComponent).join('/'));
  await githubRequest(user.id,'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repoName)+'/git/refs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref:'refs/heads/'+name,sha:baseRef.object.sha})});
  return {name,sha:baseRef.object.sha};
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
  if(restored) botsModule.reconnectStoredBots();
  app.listen(PORT, '0.0.0.0', () => console.log(`Lunaria écoute sur le port ${PORT}`));
}).catch(error => {
  console.error('[Lunaria] Démarrage suspendu pour protéger les données :',error.message);
  process.exit(1);
});
