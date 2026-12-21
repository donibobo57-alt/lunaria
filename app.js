let session = localStorage.getItem('lunaria') || '';
let me;
let page = 'Profil';
const $ = id => document.getElementById(id);
const esc = v => String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function say(text) {
  $('msg').textContent = text;
  setTimeout(() => ($('msg').textContent = ''), 4000);
}
function togglePassword(id, button) {
  const input = $(id);
  if (!input) return;
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  button.textContent = visible ? '◎' : '◉';
  button.setAttribute('aria-label', visible ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
}
function remember(value) {
  session = value;
  localStorage.setItem('lunaria', value);
}

async function api(path, body, method = body ? 'POST' : 'GET') {
  const r = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: session },
    body: body && JSON.stringify(body)
  });
  const data = await r.json();
  if (r.status === 401) { remember(''); auth(); }
  if (!r.ok) { say(data.error); throw new Error(data.error); }
  return data;
}

function auth() {
  $('nav').innerHTML = '';
  $('view').innerHTML = `<section><h2>Ton compte</h2>
    <label>Pseudo<input id="n" autocomplete="username"></label>
    <label>Mot de passe</label><div class="password-wrap"><input id="p" type="password" autocomplete="current-password"><button class="password-toggle" type="button" aria-label="Afficher le mot de passe" onclick="togglePassword('p', this)">◉</button></div>
    <button onclick="enter('login')">Se connecter</button>
    <button class="ghost" onclick="enter('register')">Créer un compte</button></section>`;
}
async function enter(kind) {
  const data = await api('/' + kind, { name: $('n').value.trim(), password: $('p').value });
  remember(data.session);
  show('Profil');
}

async function show(next) {
  page = next;
  me = await api('/me');
  $('credit').textContent = me.credit;
  $('wallpaper').style.backgroundImage = me.background ? `url("${me.background}")` : '';
  $('nav').innerHTML = ['Profil', 'Amis', 'Scripts', 'Protection', 'Paramètres']
    .map(t => `<button class="${t === page ? 'active' : ''}" onclick="show('${t}')">${t}</button>`).join('');
  if (page === 'Profil') await profile();
  else if (page === 'Amis') await friends();
  else if (page === 'Paramètres') settings();
  else await shop(page === 'Protection' ? 'protect' : 'bot');
}

async function friends() {
  const data = await api('/friends');
  $('view').innerHTML = `
    <section><h2>Ajouter un ami</h2>
      <p>Recherche une personne avec son pseudo Lunaria pour lui envoyer une demande.</p>
      <div class="friend-add">${field('friendName', 'Pseudo', '')}
      <button onclick="addFriend()">Envoyer la demande</button></div>
    </section>
    <section><h2>Mes amis · ${data.friends.length}</h2>
      ${data.friends.map(p => `<article class="friend-row">
        <img class="avatar small" src="${esc(p.avatar || 'icon.jpg')}" alt="">
        <div class="friend-info"><strong>${esc(p.name)}</strong><small>${esc(p.bio || 'Membre de Lunaria')}</small></div>
        <button onclick="openChat(${p.id}, '${esc(p.name)}')">Message privé</button>
        <button class="ghost" onclick="removeFriend(${p.friendshipId})" aria-label="Retirer cet ami">×</button>
      </article>`).join('') || '<p>Tu n’as pas encore d’amis. Envoie une demande pour commencer !</p>'}
    </section>
    <section><h2>Demandes reçues · ${data.incoming.length}</h2>
      ${data.incoming.map(p => `<article class="friend-row">
        <img class="avatar small" src="${esc(p.avatar || 'icon.jpg')}" alt="">
        <strong>${esc(p.name)}</strong>
        <button onclick="acceptFriend(${p.requestId})">Accepter</button>
        <button class="ghost" onclick="removeFriend(${p.requestId})">Refuser</button>
      </article>`).join('') || '<p>Aucune demande en attente.</p>'}
    </section>
    <section><h2>Demandes envoyées · ${data.outgoing.length}</h2>
      ${data.outgoing.map(p => `<p>${esc(p.name)} · En attente</p>`).join('') || '<p>Aucune demande envoyée.</p>'}
    </section>`;
}
async function addFriend() {
  await api('/friends/request', { name: $('friendName').value.trim() });
  say('Demande envoyée');
  await friends();
}
async function acceptFriend(id) {
  await api(`/friends/${id}/accept`);
  say('Demande acceptée');
  await friends();
}
async function removeFriend(id) {
  await api(`/friends/${id}`, null, 'DELETE');
  say('Demande ou amitié supprimée');
  await friends();
}
async function openChat(id, name) {
  const data = await api(`/messages/${id}`);
  $('view').innerHTML = `
    <section class="chat-head"><button class="ghost" onclick="show('Amis')">← Amis</button><h2>${esc(name)}</h2><small>Conversation privée entre amis</small></section>
    <section class="private-chat" id="chatMessages">
      ${data.messages.map(m => `<div class="message ${m.senderId === me.id ? 'mine' : ''}"><p>${esc(m.body)}</p><small>${new Date(m.createdAt).toLocaleString()}</small></div>`).join('') || '<p>Début de votre conversation.</p>'}
    </section>
    <section class="chat-compose"><textarea id="messageBody" rows="2" maxlength="2000" placeholder="Écris un message privé…"></textarea>
      <button onclick="sendMessage(${id}, '${esc(name)}')">Envoyer</button></section>`;
}
async function sendMessage(id, name) {
  const body = $('messageBody').value.trim();
  if (!body) return;
  await api(`/messages/${id}`, { body });
  await openChat(id, name);
}

async function profile() {
  const bot = await api('/bot');
  $('view').innerHTML = `<section class="profile" style="--c1:${esc(me.color1)};--c2:${esc(me.color2)}">
    <div class="banner" id="banner"></div>
    <div class="body"><img class="avatar" src="${esc(me.avatar || 'icon.jpg')}" alt="">
    <h2>${esc(me.name)}</h2><span class="badge">${esc(me.role)}</span><p>${esc(me.bio)}</p></div></section>` +
    (bot.online
      ? `<section><img class="avatar" src="${esc(bot.avatar)}" alt=""><h2>${esc(bot.tag)}</h2>
         <p>En ligne<br>ID : ${esc(bot.id)}<br>Serveurs : ${bot.servers}</p>
         <button onclick="show('Scripts')">Choisir un script</button></section>`
      : `<section><h2>Connecte ton bot</h2>
         <label>Token du bot<input id="t" type="password" autocomplete="off"></label>
         <button onclick="connect()">Connecter le bot</button></section>`);
  if (me.banner) $('banner').style.backgroundImage = `url("${me.banner}")`;
}
async function connect() {
  say('Connexion…');
  await api('/bot', { token: $('t').value });
  setTimeout(() => show('Profil'), 2000);
}

function field(id, label, value, type = 'text') {
  return `<label>${label}<input id="${id}" type="${type}" value="${esc(value)}"></label>`;
}

function settings() {
  $('view').innerHTML = `<section><h2>Mon profil</h2>
    ${field('name', 'Pseudo', me.name)}
    ${field('bio', 'À propos de moi', me.bio)}
    ${field('avatar', 'Photo de profil (lien https)', me.avatar)}
    ${field('banner', 'Bannière (lien https)', me.banner)}
    ${field('color1', 'Couleur 1', me.color1, 'color')}
    ${field('color2', 'Couleur 2', me.color2, 'color')}
    ${field('background', 'Fond d’écran (lien https)', me.background)}
    <button onclick="saveProfile()">Enregistrer</button></section>
  <section><h2>Mot de passe</h2>
    <label>Mot de passe actuel</label><div class="password-wrap"><input id="current" type="password"><button class="password-toggle" type="button" onclick="togglePassword('current', this)" aria-label="Afficher le mot de passe">◉</button></div>
    <label>Nouveau mot de passe</label><div class="password-wrap"><input id="next" type="password"><button class="password-toggle" type="button" onclick="togglePassword('next', this)" aria-label="Afficher le mot de passe">◉</button></div>
    <button onclick="savePassword()">Changer le mot de passe</button></section>` +
  (me.role === 'owner' ? `<section><h2>Espace owner</h2>
    ${field('cred', 'Crédit affiché', me.credit)}
    <button onclick="saveCredit()">Modifier le crédit</button>
    ${field('member', 'Pseudo d’un membre', '')}
    <button class="ok" onclick="setRole(true)">Nommer admin</button>
    <button class="ghost" onclick="setRole(false)">Retirer admin</button></section>` : '') +
  `<section><button class="ghost" onclick="forget()">Supprimer mon token</button>
    <button class="ghost" onclick="logout()">Se déconnecter</button></section>`;
}

async function saveProfile() {
  const body = {};
  for (const k of ['name', 'bio', 'avatar', 'banner', 'color1', 'color2', 'background']) body[k] = $(k).value.trim();
  await api('/profile', body, 'PUT');
  await show('Paramètres');
  say('Profil enregistré');
}
async function savePassword() {
  const data = await api('/password', { current: $('current').value, next: $('next').value }, 'PUT');
  remember(data.session);
  $('current').value = $('next').value = '';
  say('Mot de passe changé');
}
async function saveCredit() {
  await api('/credit', { credit: $('cred').value }, 'PUT');
  await show('Paramètres');
  say('Crédit modifié');
}
async function setRole(admin) {
  await api('/role', { name: $('member').value.trim(), admin }, 'PUT');
  say('Rôle modifié');
}
async function forget() {
  await api('/bot', null, 'DELETE');
  say('Token supprimé');
}
function logout() {
  remember('');
  location.reload();
}

async function shop(type) {
  const list = (await api('/scripts')).filter(s => s.type === type);
  const staff = me.role !== 'member';
  const example = type === 'protect'
    ? { antiLink: true, antiSpam: true, badWords: [] }
    : { commands: [{ name: 'salut', reply: 'Coucou !' }] };
  $('view').innerHTML = (list.map(s => `<section><h3>${esc(s.title)}</h3>
    <p>${esc(s.description)}<br>Par ${esc(s.author)}${s.approved ? '' : ' (en attente)'}</p>
    <details><summary>Voir le script</summary><pre>${esc(JSON.stringify(s.content, null, 2))}</pre></details>
    ${s.approved ? `<button onclick="install(${s.id}, ${s.installed})">${s.installed ? 'Retirer de mon bot' : 'Utiliser ce script'}</button>` : ''}
    ${staff && !s.approved ? `<button class="ok" onclick="review(${s.id}, true)">Approuver</button>
      <button class="ghost" onclick="review(${s.id}, false)">Refuser</button>` : ''}
  </section>`).join('') || '<section>Aucun script pour le moment. Publie le premier !</section>') +
  `<section><h2>Créer un script</h2>
    ${field('title', 'Titre', '')}
    ${field('desc', 'Description', '')}
    <label>Script<textarea id="code" rows="8">${esc(JSON.stringify(example, null, 2))}</textarea></label>
    <button onclick="publish('${type}')">Publier</button></section>`;
}
async function install(id, installed) {
  await api(`/scripts/${id}/install`, null, installed ? 'DELETE' : 'POST');
  show(page);
}
async function review(id, ok) {
  await api(`/scripts/${id}/review`, { ok });
  show(page);
}
async function publish(type) {
  let content;
  try { content = JSON.parse($('code').value); }
  catch { return say('Le script contient une erreur'); }
  await api('/scripts', { type, content, title: $('title').value, description: $('desc').value });
  await show(page);
  say(me.role === 'member' ? 'Envoyé aux admins' : 'Publié');
}

if (session) show('Profil');
else auth();
