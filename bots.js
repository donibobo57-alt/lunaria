const crypto = require('crypto');
const { Client, GatewayIntentBits: I } = require('discord.js');
const { db } = require('./db');

if (!process.env.SECRET) throw new Error('Définis SECRET sur le serveur');
const key = crypto.scryptSync(process.env.SECRET, 'lunaria', 32);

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

// Un script = des réglages, jamais du code exécuté
function clean(s) {
  if (!s || typeof s !== 'object') throw new Error('Script invalide');
  const list = v => (Array.isArray(v) ? v : []);
  return {
    commands: list(s.commands).slice(0, 30).map(c => ({
      name: String(c?.name).toLowerCase().slice(0, 30),
      reply: String(c?.reply).slice(0, 1500)
    })),
    antiLink: !!s.antiLink,
    antiSpam: !!s.antiSpam,
    badWords: list(s.badWords).slice(0, 100).map(w => String(w).toLowerCase()).filter(Boolean)
  };
}

const bots = new Map();
function stop(id) {
  bots.get(id)?.destroy();
  bots.delete(id);
}

async function start(id, encrypted) {
  stop(id);
  const bot = new Client({
    intents: [I.Guilds, I.GuildMessages, I.MessageContent],
    allowedMentions: { parse: [] }
  });
  const recent = new Map();
  bot.on('messageCreate', async m => {
    if (m.author.bot || !m.guild) return;
    const scripts = db.prepare(`SELECT content FROM scripts JOIN installs ON script_id = scripts.id
      WHERE user_id = ? AND approved = 1`).all(id).map(r => JSON.parse(r.content));
    const text = m.content.toLowerCase();
    const who = m.guild.id + m.author.id;
    const now = Date.now();
    const times = [...(recent.get(who) || []).filter(t => now - t < 5000), now];
    recent.set(who, times);
    const blocked = !m.member?.permissions.has('ManageMessages') && scripts.some(s =>
      (s.antiLink && /https?:\/\/|discord\.gg\//.test(text)) ||
      (s.antiSpam && times.length > 5) ||
      s.badWords.some(w => text.includes(w)));
    if (blocked) return m.delete().catch(() => {});
    const command = scripts.flatMap(s => s.commands).find(c => text === '!' + c.name);
    if (command) m.reply(command.reply).catch(() => {});
  });
  try {
    await bot.login(decrypt(encrypted));
  } catch (e) {
    bot.destroy();
    throw e;
  }
  bots.set(id, bot);
}

module.exports = (app, route) => {
  route('get', '/bot', (req, user) => {
    const b = bots.get(user.id);
    if (!b?.user) return { online: false };
    return { online: true, tag: b.user.tag, id: b.user.id,
      avatar: b.user.displayAvatarURL(), servers: b.guilds.cache.size };
  });

  route('post', '/bot', async (req, user) => {
    const token = req.body.token ? encrypt(String(req.body.token).trim()) : user.token;
    if (!token) throw new Error('Ajoute un token');
    try { await start(user.id, token); }
    catch { throw new Error('Connexion refusée : vérifie le token et Message Content Intent'); }
    db.prepare('UPDATE users SET token = ? WHERE id = ?').run(token, user.id);
  });

  route('delete', '/bot', (req, user) => {
    stop(user.id);
    db.prepare('UPDATE users SET token = NULL WHERE id = ?').run(user.id);
  });

  const isStaff = user => user.role !== 'member';

  route('get', '/scripts', (req, user) =>
    db.prepare(`SELECT s.*, u.name AS author,
      EXISTS(SELECT 1 FROM installs WHERE user_id = ? AND script_id = s.id) AS installed
      FROM scripts s JOIN users u ON u.id = s.author_id
      WHERE s.approved = 1 OR s.author_id = ? OR ? = 1 ORDER BY s.id DESC`)
      .all(user.id, user.id, isStaff(user) ? 1 : 0)
      .map(s => ({ ...s, content: JSON.parse(s.content) })));

  route('post', '/scripts', (req, user) => {
    const { title, description, type, content } = req.body;
    if (!title || !description) throw new Error('Titre et description obligatoires');
    db.prepare(`INSERT INTO scripts (author_id, title, description, type, content, approved)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(user.id, String(title).slice(0, 60), String(description).slice(0, 300),
        type === 'protect' ? 'protect' : 'bot', JSON.stringify(clean(content)), isStaff(user) ? 1 : 0);
  });

  route('post', '/scripts/:id/install', (req, user) => {
    if (!db.prepare('SELECT 1 FROM scripts WHERE id = ? AND approved = 1').get(req.params.id))
      throw new Error('Script indisponible');
    db.prepare('INSERT OR IGNORE INTO installs VALUES (?, ?)').run(user.id, req.params.id);
  });

  route('delete', '/scripts/:id/install', (req, user) => {
    db.prepare('DELETE FROM installs WHERE user_id = ? AND script_id = ?').run(user.id, req.params.id);
  });

  route('post', '/scripts/:id/review', (req, user) => {
    if (!isStaff(user)) throw new Error('Réservé aux admins');
    const sql = req.body.ok
      ? 'UPDATE scripts SET approved = 1 WHERE id = ?'
      : 'DELETE FROM scripts WHERE id = ?';
    db.prepare(sql).run(req.params.id);
  });

  for (const u of db.prepare('SELECT id, token FROM users WHERE token IS NOT NULL').all()) {
    start(u.id, u.token).catch(() => console.log('Bot non démarré : ' + u.id));
  }
};
