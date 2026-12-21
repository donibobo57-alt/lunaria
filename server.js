
'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { db, hashPassword } = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const sessionHash = token => crypto.createHash('sha256').update(token).digest('hex');
const attempts = new Map();
const registrationAttempts = new Map();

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
function escapeEmail(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[character]);
}

function emailCodeHash(email, code) {
  const secret = process.env.EMAIL_CODE_SECRET || process.env.SECRET;
  if (!secret) fail('La sécurité email doit être configurée sur le serveur.');
  return crypto.createHmac('sha256', secret).update(email.toLowerCase() + ':' + code).digest('hex');
}

async function sendEmailWithProviders({ to, subject, text, html }) {
  const from = String(process.env.EMAIL_FROM || '').trim();
  if (!from) fail('Envoi email non configuré : ajoute EMAIL_FROM dans Render.');

  const match = from.match(/^(.*?)\s*<([^<>]+)>$/);
  const senderEmail = (match ? match[2] : from).trim();
  const senderName = (match ? match[1] : 'Lunaria').replace(/^["']|["']$/g, '').trim() || 'Lunaria';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
    fail('EMAIL_FROM doit contenir une adresse email valide, par exemple Lunaria <noreply@ton-domaine.fr>.');
  }

  const available = {
    resend: Boolean(process.env.RESEND_API_KEY),
    mailjet: Boolean(process.env.MAILJET_API_KEY && process.env.MAILJET_SECRET_KEY),
    brevo: Boolean(process.env.BREVO_API_KEY)
  };
  const configured = Object.keys(available).filter(provider => available[provider]);
  if (!configured.length) {
    fail('Aucun fournisseur email configuré. Ajoute une clé Resend, Mailjet ou Brevo dans Render.');
  }

  const preferred = String(process.env.EMAIL_PROVIDER || 'auto').toLowerCase();
  const order = preferred === 'auto' || !available[preferred]
    ? ['resend', 'mailjet', 'brevo']
    : [preferred, ...['resend', 'mailjet', 'brevo'].filter(provider => provider !== preferred)];
  const providers = order.filter(provider => available[provider]);
  const failures = [];

  for (const provider of providers) {
    let response;
    try {
      let url, headers, payload;
      if (provider === 'resend') {
        url = 'https://api.resend.com/emails';
        headers = {
          Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
          'Content-Type': 'application/json'
        };
        payload = { from, to: [to], subject, text, html };
      } else if (provider === 'mailjet') {
        url = 'https://api.mailjet.com/v3.1/send';
        headers = {
          Authorization: 'Basic ' + Buffer.from(
            process.env.MAILJET_API_KEY + ':' + process.env.MAILJET_SECRET_KEY
          ).toString('base64'),
          'Content-Type': 'application/json'
        };
        payload = {
          Messages: [{
            From: { Email: senderEmail, Name: senderName },
            To: [{ Email: to }],
            Subject: subject,
            TextPart: text,
            HTMLPart: html
          }]
        };
      } else {
        url = 'https://api.brevo.com/v3/smtp/email';
        headers = {
          'api-key': process.env.BREVO_API_KEY,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        };
        payload = {
          sender: { email: senderEmail, name: senderName },
          to: [{ email: to }],
          subject,
          textContent: text,
          htmlContent: html
        };
      }

      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000)
      });
      if (response.ok) {
        console.info('[Lunaria] Email de vérification accepté par', provider);
        return { provider };
      }

      let detail = '';
      try {
        const result = await response.json();
        detail = String(result.message || result.error || result.ErrorMessage || '');
      } catch {}
      failures.push(provider + ' HTTP ' + response.status);
      console.error('[Lunaria] Échec fournisseur email:', provider, response.status, detail.slice(0, 180));
    } catch (error) {
      failures.push(provider + ' indisponible');
      console.error('[Lunaria] Fournisseur email inaccessible:', provider, String(error && error.message || 'erreur').slice(0, 120));
    }
  }

  fail('Aucun fournisseur email n’a accepté l’envoi (' + failures.join(', ') + '). Vérifie la clé API et l’expéditeur vérifié dans le service choisi.');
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

// INSCRIPTION AVEC VÉRIFICATION EMAIL (Resend).
route('post', '/register/start', async req => {
  const now=Date.now(), ip=req.ip || 'unknown';
  const recent=(registrationAttempts.get(ip)||[]).filter(time=>now-time<60*60*1000);
  if(recent.length>=8) fail('Trop de demandes depuis cette connexion. Réessaie plus tard.');
  registrationAttempts.set(ip,[...recent,now]);
  const body=req.body||{};
  const email=String(body.email||'').trim().toLowerCase();
  const name=String(body.name||'').trim();
  const handle=String(body.handle||'').trim().toLowerCase();
  checkName(name); checkHandle(handle); checkPassword(body.password);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254) fail('Adresse email invalide.');
  if(name.toLowerCase()==='owner') fail('Pseudo réservé.');
  if(db.prepare('SELECT 1 FROM users WHERE name=? COLLATE NOCASE').get(name)) fail('Pseudo déjà pris.');
  if(db.prepare('SELECT 1 FROM users WHERE handle=? COLLATE NOCASE').get(handle)) fail('Identifiant @ déjà utilisé.');
  if(db.prepare('SELECT 1 FROM users WHERE email=? COLLATE NOCASE').get(email)) fail('Cette adresse email est déjà associée à un compte.');
  const previous=db.prepare('SELECT sent_at FROM email_verifications WHERE email=?').get(email);
  if(previous && Date.now()-previous.sent_at<60000) fail('Attends une minute avant de demander un nouveau code.');
  if(!process.env.EMAIL_FROM) fail('Envoi email non configuré : ajoute EMAIL_FROM dans Render.');
  const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  const emailText='Bonjour '+name+',\n\nVous avez reçu un code de vérification pour créer votre compte Lunaria.\n\n'+code+'\n\nTon pseudo : '+name+' (@'+handle+')\nEst-ce bien toi ? Si tu n’es pas à l’origine de cette demande, ignore cet email.\n\nCe code expire dans 10 minutes. Ne le partage avec personne.';
  const emailHtml=`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:32px 12px;background:#f4f0fa;font-family:Arial,Helvetica,sans-serif;color:#292333">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e8e0f0;border-radius:22px;overflow:hidden">
          <tr><td style="padding:24px 26px 8px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td><div style="width:42px;height:42px;line-height:42px;text-align:center;border-radius:12px;background:#30243f;color:#fff;font-size:25px;font-weight:800;font-family:Arial,Helvetica,sans-serif">L</div></td><td style="padding-left:12px;font-size:19px;font-weight:700;color:#342943">Lunaria</td></tr></table></td></tr>
          <tr><td style="padding:22px 26px 8px"><h1 style="margin:0 0 12px;font-size:25px;line-height:1.25">Bonjour ${escapeEmail(name)} !</h1><p style="margin:0;font-size:15px;line-height:1.6;color:#62596c">Vous avez reçu un code de vérification pour créer votre compte Lunaria.</p></td></tr>
          <tr><td align="center" style="padding:28px 22px 24px"><div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#80758d;margin-bottom:12px">Ton code de vérification</div><div style="display:inline-block;padding:17px 24px;border:1px solid #e4d8f0;border-radius:16px;background:#faf7fd;color:#39294c;font-size:38px;font-weight:700;letter-spacing:9px;font-family:Arial,Helvetica,sans-serif">${code}</div><p style="margin:14px 0 0;font-size:13px;color:#786e82">Tu peux sélectionner le code pour le copier.</p></td></tr>
          <tr><td style="padding:0 26px 24px"><div style="height:1px;background:#eee8f3"></div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px"><tr><td align="left"><div style="font-size:11px;color:#897f92;margin-bottom:4px">TON PROFIL</div><strong style="font-size:14px;color:#392f46">${escapeEmail(name)}</strong><div style="font-size:12px;color:#81768b">@${escapeEmail(handle)}</div></td><td align="right" style="font-size:13px;color:#6b5b7d;font-weight:600">Est-ce bien toi ?</td></tr></table></td></tr>
          <tr><td style="padding:16px 26px;background:#faf8fc;font-size:12px;line-height:1.6;color:#81768b">Ce code expire dans 10 minutes. Ne le partage avec personne. Si tu n’as pas demandé ce code, ignore cet email.</td></tr>
        </table></body></html>`;
  await sendEmailWithProviders({
    to: email,
    subject: 'Ton code de vérification Lunaria',
    text: emailText,
    html: emailHtml
  });
  db.prepare('INSERT INTO email_verifications(email,code_hash,expires_at,sent_at,attempts) VALUES(?,?,?,?,0) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,sent_at=excluded.sent_at,attempts=0')
    .run(email,emailCodeHash(email,code),Date.now()+10*60*1000,Date.now());
  return {ok:true,email};
}, true);

route('post', '/register/complete', req => {
  const body=req.body||{};
  const email=String(body.email||'').trim().toLowerCase();
  const code=String(body.code||'').trim();
  const name=String(body.name||'').trim();
  const handle=String(body.handle||'').trim().toLowerCase();
  checkName(name); checkHandle(handle); checkPassword(body.password);
  if(!/^\d{6}$/.test(code)) fail('Code à 6 chiffres invalide.');
  const pending=db.prepare('SELECT * FROM email_verifications WHERE email=?').get(email);
  if(!pending || pending.expires_at<Date.now()) fail('Code expiré. Demande un nouveau code.');
  if(pending.attempts>=5) { db.prepare('DELETE FROM email_verifications WHERE email=?').run(email); fail('Trop de tentatives. Demande un nouveau code.'); }
  const supplied=Buffer.from(emailCodeHash(email,code),'hex'), expected=Buffer.from(pending.code_hash,'hex');
  if(supplied.length!==expected.length || !crypto.timingSafeEqual(supplied,expected)) {
    db.prepare('UPDATE email_verifications SET attempts=attempts+1 WHERE email=?').run(email);
    fail('Code incorrect.');
  }
  if(db.prepare('SELECT 1 FROM users WHERE name=? COLLATE NOCASE').get(name)) fail('Pseudo déjà pris.');
  if(db.prepare('SELECT 1 FROM users WHERE handle=? COLLATE NOCASE').get(handle)) fail('Identifiant @ déjà utilisé.');
  if(db.prepare('SELECT 1 FROM users WHERE email=? COLLATE NOCASE').get(email)) fail('Cette adresse email est déjà utilisée.');
  const color1=/^#[0-9a-fA-F]{6}$/.test(body.color1)?body.color1:'#d9c7f5';
  const color2=/^#[0-9a-fA-F]{6}$/.test(body.color2)?body.color2:'#f3c9dc';
  const avatar=checkProfileImage(body.avatar,'Photo de profil');
  const banner=checkProfileImage(body.banner,'Bannière');
  const salt=crypto.randomBytes(16).toString('hex');
  const result=db.prepare('INSERT INTO users(name,handle,email,salt,hash,bio,avatar,banner,color1,color2) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(name,handle,email,salt,hashPassword(body.password,salt),String(body.bio||'').slice(0,190),avatar,banner,color1,color2);
  db.prepare('DELETE FROM email_verifications WHERE email=?').run(email);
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

  const recent = (attempts.get(key) || [])
    .filter(t => now - t < 10 * 60 * 1000);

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
  const result = db.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ? AND addressee_id = ? AND status = 'pending'")
    .run(Number(req.params.id), user.id);
  if (!result.changes) fail('Demande introuvable');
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
    service: 'lunaria',
    storage: process.env.DB_PATH ? 'configured' : 'default'
  });
});

// EXPLORATEUR DE DÉPÔTS GITHUB PUBLICS (lecture seule)
function githubPart(value, label) {
  const clean = String(value || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(clean) || clean === '.' || clean === '..') fail(label + ' invalide');
  return clean;
}
route('get', '/github/:owner/:repo', async (req) => {
  const owner = githubPart(req.params.owner, 'Propriétaire');
  const repoName = githubPart(req.params.repo.replace(/\.git$/i, ''), 'Dépôt');
  const response = await fetch('https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repoName), {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Lunaria-App' },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) fail(response.status === 404 ? 'Dépôt public introuvable (ou privé)' : 'GitHub indisponible (' + response.status + ')');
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
  const response = await fetch(endpoint, { headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App'}, signal:AbortSignal.timeout(10000) });
  if (!response.ok) fail(response.status === 404 ? 'Dossier ou fichier introuvable' : 'GitHub indisponible (' + response.status + ')');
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
  const response = await fetch(endpoint, { headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App'}, signal:AbortSignal.timeout(10000) });
  if (!response.ok) fail(response.status === 404 ? 'Fichier introuvable' : 'GitHub indisponible (' + response.status + ')');
  const data=await response.json();
  if (Array.isArray(data) || data.type !== 'file' || data.size > 200000) fail('Ce fichier ne peut pas être affiché (limite 200 Ko)');
  return { name:data.name, path:data.path, encoding:data.encoding, content:data.encoding === 'base64' ? Buffer.from(data.content.replace(/\\n/g,''),'base64').toString('utf8') : data.content, htmlUrl:data.html_url };
});

// ROUTES DES BOTS
require('./bots')(app, route);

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
