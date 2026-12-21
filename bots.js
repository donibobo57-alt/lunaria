'use strict';
const crypto = require('crypto');
const { Client, GatewayIntentBits: I } = require('discord.js');
const { db } = require('./db');

if (!process.env.SECRET) throw new Error('Définis SECRET sur le serveur');
const key = crypto.scryptSync(process.env.SECRET, 'lunaria', 32);
const bots = new Map();
const botKey = (userId, slot) => userId + ':' + slot;
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(text), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function decrypt(value) {
  const [iv, tag, data] = value.split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString();
}
function clean(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Configuration de script invalide');
  const list = v => Array.isArray(v) ? v : [];
  return {
    commands: list(s.commands).slice(0, 30).map(c => ({
      name: String(c?.name || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30),
      reply: String(c?.reply || '').slice(0, 1500)
    })).filter(c => c.name && c.reply),
    antiLink: !!s.antiLink, antiSpam: !!s.antiSpam,
    badWords: list(s.badWords).slice(0, 100).map(w => String(w).toLowerCase().slice(0, 60)).filter(Boolean)
  };
}
function stop(userId, slot) {
  const key = botKey(userId, slot);
  bots.get(key)?.destroy();
  bots.delete(key);
}
async function start(userId, slot, encrypted) {
  stop(userId, slot);
  const client = new Client({ intents: [I.Guilds, I.GuildMessages, I.MessageContent], allowedMentions: { parse: [] } });
  const recent = new Map();
  client.on('messageCreate', async m => {
    if (m.author.bot || !m.guild) return;
    const scripts = db.prepare(`SELECT s.content FROM scripts s JOIN bot_installs i ON i.script_id=s.id
      WHERE i.user_id=? AND i.slot=? AND s.approved=1`).all(userId, slot).map(r => JSON.parse(r.content));
    const text = m.content.toLowerCase(), who = m.guild.id + ':' + m.author.id, now = Date.now();
    const times = [...(recent.get(who) || []).filter(t => now - t < 5000), now];
    recent.set(who, times);
    const protectedMember = m.member?.permissions.has('ManageMessages');
    const blocked = !protectedMember && scripts.some(s =>
      (s.antiLink && /https?:\\/\\/|discord\\.gg\\//.test(text)) ||
      (s.antiSpam && times.length > 5) || s.badWords.some(w => text.includes(w)));
    if (blocked) { await m.delete().catch(() => {}); return; }
    const command = scripts.flatMap(s => s.commands).find(c => text === '!' + c.name);
    if (command) await m.reply(command.reply).catch(() => {});
  });
  await client.login(decrypt(encrypted));
  bots.set(botKey(userId, slot), client);
}
function getProfile(userId, slot) {
  const client = bots.get(botKey(userId, slot));
  if (!client?.user) return { slot, online: false };
  return { slot, online: true, id: client.user.id, tag: client.user.tag,
    avatar: client.user.displayAvatarURL(), servers: client.guilds.cache.size };
}
module.exports = (app, route) => {
  route('get', '/bots', (req, user) => [1,2,3].map(slot => getProfile(user.id, slot)));
  route('post', '/bots/:slot', async (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    const raw = String(req.body?.token || '').trim();
    if (!raw || raw.length > 200) throw new Error('Token du bot manquant ou invalide');
    const encrypted = encrypt(raw);
    try { await start(user.id, slot, encrypted); }
    catch { throw new Error('Connexion refusée : vérifie le token du bot et les intents Discord nécessaires.'); }
    db.prepare('INSERT INTO bot_slots(user_id,slot,token,created_at) VALUES(?,?,?,?) ON CONFLICT(user_id,slot) DO UPDATE SET token=excluded.token,created_at=excluded.created_at')
      .run(user.id, slot, encrypted, Date.now());
    if (slot === 1) db.prepare('UPDATE users SET token=NULL WHERE id=?').run(user.id);
    return getProfile(user.id, slot);
  });
  route('delete', '/bots/:slot', (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    stop(user.id, slot);
    db.prepare('DELETE FROM bot_slots WHERE user_id=? AND slot=?').run(user.id, slot);
    db.prepare('DELETE FROM bot_installs WHERE user_id=? AND slot=?').run(user.id, slot);
  });
  route('get', '/bots/:slot/scripts', (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    return db.prepare(`SELECT s.id,s.title,s.description,s.type,s.content,s.approved,
      EXISTS(SELECT 1 FROM bot_installs i WHERE i.user_id=? AND i.slot=? AND i.script_id=s.id) AS installed
      FROM scripts s WHERE s.approved=1 OR s.author_id=? ORDER BY s.id DESC`)
      .all(user.id,slot,user.id).map(s=>({...s,content:JSON.parse(s.content)}));
  });
  route('post', '/bots/:slot/scripts/:id', (req, user) => {
    const slot=Number(req.params.slot), id=Number(req.params.id);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    if (!db.prepare('SELECT 1 FROM scripts WHERE id=? AND approved=1').get(id)) throw new Error('Script indisponible');
    db.prepare('INSERT OR IGNORE INTO bot_installs(user_id,slot,script_id) VALUES(?,?,?)').run(user.id,slot,id);
  });
  route('delete', '/bots/:slot/scripts/:id', (req, user) => {
    const slot=Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    db.prepare('DELETE FROM bot_installs WHERE user_id=? AND slot=? AND script_id=?').run(user.id,slot,Number(req.params.id));
  });
  route('get', '/scripts', (req,user) => db.prepare(`SELECT s.*,u.name AS author,
    EXISTS(SELECT 1 FROM installs i WHERE i.user_id=? AND i.script_id=s.id) AS installed
    FROM scripts s JOIN users u ON u.id=s.author_id
    WHERE s.approved=1 OR s.author_id=? OR ?=1 ORDER BY s.id DESC`)
    .all(user.id,user.id,user.role!=='member'?1:0).map(s=>({...s,content:JSON.parse(s.content)})));
  route('post', '/scripts', (req,user) => {
    const {title,description,type,content}=req.body||{};
    if(!title||!description) throw new Error('Titre et description obligatoires');
    const config=clean(content);
    db.prepare('INSERT INTO scripts(author_id,title,description,type,content,approved) VALUES(?,?,?,?,?,?)')
      .run(user.id,String(title).slice(0,60),String(description).slice(0,300),type==='protect'?'protect':'bot',JSON.stringify(config),user.role!=='member'?1:0);
  });
  route('post', '/scripts/import-github', async (req,user) => {
    const {repoUrl,filePath,title,description,type}=req.body||{};
    let url;
    try { url=new URL(String(repoUrl)); } catch { throw new Error('Lien GitHub invalide'); }
    if(url.hostname!=='github.com') throw new Error('Seuls les dépôts github.com sont acceptés');
    const parts=url.pathname.split('/').filter(Boolean);
    if(parts.length!==2 || !/^[a-zA-Z0-9_.-]+$/.test(parts[0]) || !/^[a-zA-Z0-9_.-]+$/.test(parts[1])) throw new Error('Indique le lien simple du dépôt, sans chemin de fichier');
    const path=String(filePath||'').replace(/^\/+|\/+$/g,'');
    if(!path || path.split('/').some(p=>!p || p==='.' || p==='..')) throw new Error('Chemin du fichier JSON requis');
    const apiUrl='https://api.github.com/repos/'+parts[0]+'/'+parts[1]+'/contents/'+path.split('/').map(encodeURIComponent).join('/');
    const response=await fetch(apiUrl,{headers:{Accept:'application/vnd.github+json','User-Agent':'Lunaria-App'}});
    if(!response.ok) throw new Error(response.status===404?'Fichier introuvable ou dépôt privé':'Impossible de lire ce dépôt GitHub');
    const file=await response.json();
    if(file.type!=='file' || !file.content || file.size>30000) throw new Error('Le fichier doit être un petit fichier JSON');
    const decoded=Buffer.from(file.content.replace(/\\n/g,''),'base64').toString('utf8');
    let config; try { config=clean(JSON.parse(decoded)); } catch { throw new Error('Le fichier doit contenir une configuration JSON Lunaria valide'); }
    if(!title||!description) throw new Error('Titre et description obligatoires');
    db.prepare('INSERT INTO scripts(author_id,title,description,type,content,approved) VALUES(?,?,?,?,?,?)')
      .run(user.id,String(title).slice(0,60),String(description).slice(0,300),type==='protect'?'protect':'bot',JSON.stringify(config),user.role!=='member'?1:0);
  });
  route('post', '/scripts/:id/install', (req,user) => {
    if(!db.prepare('SELECT 1 FROM scripts WHERE id=? AND approved=1').get(req.params.id)) throw new Error('Script indisponible');
    db.prepare('INSERT OR IGNORE INTO installs VALUES(?,?)').run(user.id,req.params.id);
  });
  route('delete', '/scripts/:id/install', (req,user) => db.prepare('DELETE FROM installs WHERE user_id=? AND script_id=?').run(user.id,req.params.id));
  route('post', '/scripts/:id/review', (req,user) => {
    if(user.role==='member') throw new Error('Réservé aux admins');
    db.prepare(req.body?.ok?'UPDATE scripts SET approved=1 WHERE id=?':'DELETE FROM scripts WHERE id=?').run(req.params.id);
  });
  for(const b of db.prepare('SELECT user_id,slot,token FROM bot_slots').all())
    start(b.user_id,b.slot,b.token).catch(()=>console.log('Bot non démarré : '+b.user_id+':'+b.slot));
  // Compatibilité : les anciennes installations stockaient un seul token dans users.token.
  for(const u of db.prepare('SELECT id,token FROM users WHERE token IS NOT NULL').all()) {
    const exists=db.prepare('SELECT 1 FROM bot_slots WHERE user_id=? AND slot=1').get(u.id);
    if(!exists) start(u.id,1,u.token).then(()=>db.prepare('INSERT OR IGNORE INTO bot_slots VALUES(?,?,?,?)').run(u.id,1,u.token,Date.now())).catch(()=>{});
  }
};
