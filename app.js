let session = localStorage.getItem('lunaria') || '';
let me;
let page = 'Profil';
let notificationTimer = null;
let botUptimeTimer = null;
let deferredInstallPrompt = null;
let appServiceWorker = null;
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

async function refreshNotificationBadge() {
  if (!session) return;
  try {
    const data = await api('/notifications');
    const badge = $('notificationCount');
    if (!badge) return;
    badge.textContent = data.unread > 9 ? '9+' : String(data.unread);
    badge.hidden = data.unread === 0;
  } catch {}
}
async function showNotifications() {
  const data = await api('/notifications');
  $('view').innerHTML = `<section><div class="bot-slot-head"><h2>Notifications</h2><button class="ghost" onclick="markAllNotificationsRead()">Tout marquer comme lu</button></div><p>Demandes d’amis et nouveaux messages reçus sur Lunaria.</p></section>` +
    (data.notifications.map(n => `<section class="notification-row ${n.readAt ? 'is-read' : 'is-unread'}"><div class="bot-slot-head"><strong>${esc(n.title)}</strong><small>${new Date(n.createdAt).toLocaleString()}</small></div><p>${esc(n.body)}</p><button onclick="openNotification(${n.id}, '${esc(n.link)}')">${n.link === 'Amis' ? 'Ouvrir les amis' : 'Ouvrir'}</button></section>`).join('') || '<section>Aucune notification pour le moment.</section>');
}
async function openNotification(id, link) {
  await api('/notifications/read', { id });
  await refreshNotificationBadge();
  if (link === 'Amis') await show('Amis'); else await showNotifications();
}
async function markAllNotificationsRead() {
  await api('/notifications/read-all', {});
  await refreshNotificationBadge();
  await showNotifications();
}

async function show(next) {
  page = next;
  if(next!=='Bots' && botUptimeTimer){clearInterval(botUptimeTimer);botUptimeTimer=null;}
  me = await api('/me');
  $('credit').textContent = me.credit;
  // Le logo officiel reste réservé à l'identité de l'application ; le fond est indépendant.
  $('nav').innerHTML = ['Profil', 'Bots', 'Amis', 'GitHub', 'Scripts', 'Protection', 'Paramètres']
    .map(t => `<button class="${t === page ? 'active' : ''}" onclick="show('${t}')">${t}</button>`).join('');
  if (page === 'Profil') await profile();
  else if (page === 'GitHub') await githubPage();
  else if (page === 'Bots') await botsPage();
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
        <img class="avatar small" src="${esc(p.avatar || 'assets/lunaria_icon.jpg')}" alt="">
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
  $('view').innerHTML = `<section class="profile" style="--c1:${esc(me.color1)};--c2:${esc(me.color2)}">
    <div class="banner" id="banner"></div>
    <div class="body"><img class="avatar" src="${esc(me.avatar || 'assets/lunaria_icon.jpg')}" alt="">
    <h2>${esc(me.name)}</h2><span class="badge">${esc(me.role)}</span><p>${esc(me.bio || 'Bienvenue sur Lunaria.')}</p>
    <button onclick="show('Paramètres')">Modifier mon profil</button></div></section>
    <section><h2>Mes bots</h2><p>Gère tes trois emplacements depuis une page dédiée.</p><button onclick="show('Bots')">Ouvrir mes bots</button></section>
    <section><h2>Mes scripts</h2><p>Crée un script dans Lunaria ou importe une configuration JSON depuis un dépôt GitHub public.</p><button onclick="show('Scripts')">Explorer les scripts</button></section>`;
  if (me.banner) $('banner').style.backgroundImage = `url("${me.banner}")`;
}
function formatBotUptime(ms) {
  const total=Math.floor(Math.max(0,ms||0)/1000), days=Math.floor(total/86400), hours=Math.floor(total%86400/3600), minutes=Math.floor(total%3600/60), seconds=total%60;
  return [days?days+' j':null,hours+' h',minutes+' min',seconds+' s'].filter(Boolean).join(' ');
}
async function refreshBotUptimes() {
  try {
    const slots=await api('/bots');
    for(const b of slots) {
      const node=$('botUptime'+b.slot);
      if(node) node.textContent=b.online?'Connecté depuis '+formatBotUptime(b.uptimeMs):'Bot hors ligne';
    }
  } catch {}
}
async function botsPage() {
  if(botUptimeTimer) clearInterval(botUptimeTimer);
  const slots = await api('/bots');
  $('view').innerHTML = `<section><h2>Mes bots Discord</h2><p>Trois emplacements indépendants. Connecte uniquement des applications bot Discord officielles que tu contrôles. Les jetons sont chiffrés sur le serveur et ne sont jamais réaffichés. La durée mesure la connexion actuelle du bot.</p></section>` +
  slots.map(b => `<section class="bot-slot">
    <div class="bot-slot-head"><span class="badge">Emplacement ${b.slot}</span><span class="status ${b.online?'online':'offline'}">${b.online?'Connecté':'Non connecté'}</span></div>
    ${b.online ? `<div class="bot-profile"><img class="avatar small" src="${esc(b.avatar)}" alt=""><div><h3>${esc(b.tag)}</h3><p>ID : ${esc(b.id)} · Serveurs : ${b.servers}</p><p id="botUptime${b.slot}">Connecté depuis ${formatBotUptime(b.uptimeMs)}</p><small>Depuis : ${b.connectedSince?new Date(b.connectedSince).toLocaleString():'—'}</small></div></div>
      <button onclick="showBotScripts(${b.slot})">Choisir les scripts</button>
      <button class="ghost" onclick="removeBot(${b.slot})">Supprimer ce bot</button>`
      : `<h3>Ajouter un bot à cet emplacement</h3><label>Jeton du bot Discord<input id="botToken${b.slot}" type="password" autocomplete="off" placeholder="Jeton du bot (stocké chiffré)"></label>
      <button onclick="connectBot(${b.slot})">Connecter ce bot</button>`}
  </section>`).join('');
  botUptimeTimer=setInterval(refreshBotUptimes,10000);
}
async function connectBot(slot) {
  const token=$('botToken'+slot)?.value.trim();
  if(!token) return say('Ajoute le jeton du bot');
  await api('/bots/'+slot,{token});
  say('Bot connecté à l’emplacement '+slot);
  await botsPage();
}
async function removeBot(slot) {
  if(!confirm('Supprimer ce bot et ses associations de scripts ?')) return;
  await api('/bots/'+slot,null,'DELETE');
  say('Bot supprimé');
  await botsPage();
}
async function showBotScripts(slot) {
  const list=await api('/bots/'+slot+'/scripts');
  $('view').innerHTML=`<section><button class="ghost" onclick="show('Bots')">← Mes bots</button><h2>Scripts du bot ${slot}</h2><p>Choisis les configurations actives pour cet emplacement.</p></section>`+
  (list.map(s=>`<section><span class="badge">${s.type==='protect'?'Protection':'Communauté'}</span><h3>${esc(s.title)}</h3><p>${esc(s.description)}</p><details><summary>Détails de la configuration</summary><pre>${esc(JSON.stringify(s.content,null,2))}</pre></details>
    <button onclick="toggleBotScript(${slot},${s.id},${!!s.installed})">${s.installed?'Retirer de ce bot':'Associer à ce bot'}</button></section>`).join('')||'<section>Aucun script disponible. Explore la bibliothèque.</section>')+
  `<section><button onclick="show('Scripts')">Parcourir la bibliothèque</button></section>`;
}
async function toggleBotScript(slot,id,installed) {
  await api('/bots/'+slot+'/scripts/'+id,null,installed?'DELETE':'POST');
  say(installed?'Script retiré':'Script associé au bot');
  await showBotScripts(slot);
}

let githubRepoState = null;
async function githubPage() {
  $('view').innerHTML = `<section><h2>Dépôts GitHub</h2><p>Explore les dépôts publics et consulte leurs fichiers. Les dépôts privés nécessiteront une connexion GitHub sécurisée dans une prochaine étape.</p><label>URL ou nom du dépôt<input id="ghRepo" placeholder="ex. octocat/Hello-World"></label><button onclick="openGithubRepo()">Ouvrir le dépôt</button></section><div id="githubBrowser"></div>`;
}
async function openGithubRepo(path = '') {
  const input=$('ghRepo');
  const raw=input ? input.value.trim() : (githubRepoState ? githubRepoState.name : '');
  const match=raw.match(/(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if(!match) return say('Entre un dépôt au format propriétaire/nom');
  const owner=match[1], name=match[2].replace(/\.git$/i,'');
  const meta=await api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name));
  const listing=await api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)+'/files?ref='+encodeURIComponent(meta.defaultBranch)+'&path='+encodeURIComponent(path));
  githubRepoState={name:meta.name,owner,name,branch:meta.defaultBranch,path};
  const crumbs=path ? path.split('/') : [];
  $('githubBrowser').innerHTML=`<section><h3>${esc(meta.name)}</h3><p>${esc(meta.description)}<br>Branche : ${esc(meta.defaultBranch)} · ⭐ ${meta.stars}</p><a href="${esc(meta.htmlUrl)}" target="_blank" rel="noopener">Ouvrir sur GitHub</a><p><button class="ghost" onclick="openGithubRepo('')">Racine</button>${crumbs.map((part,i)=>'<button class="ghost" onclick="openGithubRepo(\''+esc(crumbs.slice(0,i+1).join('/'))+'\')">'+esc(part)+'</button>').join('')}</p>${listing.items.map(item=>{const safePath=encodeURIComponent(item.path).replace(/'/g,'%27');return `<div class="github-file-row"><span>${item.type==='dir'?'📁':'📄'} ${esc(item.name)}</span><button onclick="${item.type==='dir' ? "openGithubRepo(decodeURIComponent('"+safePath+"'))" : "readGithubFile(decodeURIComponent('"+safePath+"'))"}">${item.type==='dir'?'Ouvrir':'Lire'}</button></div>`;}).join('') || '<p>Dossier vide.</p>'}</section><section id="githubFilePreview"><p>Sélectionne un fichier pour le lire.</p></section>`;
}
async function readGithubFile(path) {
  if(!githubRepoState) return;
  const {owner,name,branch}=githubRepoState;
  const file=await api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)+'/read?ref='+encodeURIComponent(branch)+'&path='+encodeURIComponent(path));
  const target=$('githubFilePreview');
  if(target) target.innerHTML='<h3>'+esc(file.path)+'</h3><pre>'+esc(file.content)+'</pre><p>Lecture seule : le code importé n’est jamais exécuté par Lunaria.</p>';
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
  `<section><button class="ghost" onclick="show('Bots')">Gérer mes trois bots</button>
    <button class="ghost" onclick="logout()">Se déconnecter</button></section>`;
}

async function saveProfile() {
  const body = {};
  for (const k of ['name', 'bio', 'avatar', 'banner', 'color1', 'color2']) body[k] = $(k).value.trim();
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
  await show('Bots');
  say('Gère tes trois emplacements depuis la page Bots.');
}
async function logout() {
  try { await api('/logout', {}, 'POST'); } catch {}
  remember('');
  location.reload();
}

async function shop(type) {
  const list=(await api('/scripts')).filter(s=>s.type===type), staff=me.role!=='member';
  const example=type==='protect'?{category:'Sécurité',icon:'🛡️',antiLink:true,antiSpam:true,badWords:[],commands:[]}:{category:'Communauté',icon:'✨',commands:[{name:'salut',description:'Répond au message de bienvenue',question:'Comment souhaites-tu être accueilli ?',reply:'Coucou ! Bienvenue dans la communauté.'}],antiLink:false,antiSpam:false,badWords:[]};
  $('view').innerHTML=`<section><h2>${type==='protect'?'Protection':'Bibliothèque de scripts'}</h2><p>Crée tes propres packs, modifie-les et garde-les privés ou propose-les à la communauté. Jusqu’à 100 commandes par script.</p>
    <button class="${type==='bot'?'':'ghost'}" onclick="show('Scripts')">Communauté</button><button class="${type==='protect'?'':'ghost'}" onclick="show('Protection')">Protection</button></section>`+
  (list.map(s=>`<section><div class="bot-slot-head"><span class="badge">${esc(s.content.category||s.type)} · ${s.content.commands?.length||0}/100</span><span>${s.visibility==='private'?'Privé':s.approved?'Communauté':'En attente'}</span></div><h3>${esc(s.content.icon||'✨')} ${esc(s.title)}</h3><p>${esc(s.description)}<br>Par ${esc(s.author)}</p>
    <details><summary>Afficher les commandes et descriptions</summary>${(s.content.commands||[]).map(c=>`<details class="command-detail"><summary>!${esc(c.name)} — ${esc(c.description||'Sans description')}</summary><p>${esc(c.question||'')}</p><p><strong>Réponse :</strong> ${esc(c.reply)}</p></details>`).join('')||'<p>Aucune commande dans ce pack.</p>'}<details><summary>Options de protection</summary><pre>${esc(JSON.stringify({antiLink:s.content.antiLink,antiSpam:s.content.antiSpam,badWords:s.content.badWords},null,2))}</pre></details></details>
    ${s.author===me.name?'<button onclick="editScript('+s.id+')">Modifier</button><button class="ghost" onclick="deleteScript('+s.id+')">Supprimer</button>':''}
    ${s.approved?'<button onclick="show(\'Bots\')">Associer à un bot</button>':''}
    ${staff&&!s.approved?'<button class="ok" onclick="review('+s.id+',true)">Approuver</button><button class="ghost" onclick="review('+s.id+',false)">Refuser</button>':''}
  </section>`).join('')||'<section>Aucun script pour le moment.</section>')+
  `<section><h2 id="scriptFormTitle">Créer un script</h2><p>Éditeur structuré : les commandes restent des réponses textuelles, le code importé n’est jamais exécuté.</p>
    ${field('title','Titre','')}${field('desc','Description','')}${field('category','Catégorie',type==='protect'?'Sécurité':'Communauté')}${field('scriptIcon','Icône (emoji)','✨')}
    <label>Commandes JSON (100 maximum)<textarea id="code" rows="12">${esc(JSON.stringify(example,null,2))}</textarea></label>
    <p>Chaque commande utilise name, description, question et reply. Exemple : !salut.</p>
    <label>Publication<select id="visibility"><option value="private">Privé · visible uniquement par moi</option><option value="community">Proposer à la communauté</option></select></label>
    <button id="scriptSaveButton" onclick="publish('${type}')">Créer le script</button><button class="ghost" onclick="resetScriptEditor('${type}')">Nouveau</button>
  </section>`;
}
function toggleScriptSource() {
  const github=$('scriptSource').value==='github';
  $('appScriptSource').hidden=github;
  $('githubScriptSource').hidden=!github;
}

async function install(id, installed) {
  await api(`/scripts/${id}/install`, null, installed ? 'DELETE' : 'POST');
  show(page);
}
async function review(id, ok) {
  await api(`/scripts/${id}/review`, { ok });
  show(page);
}
let editingScriptId=null;
function resetScriptEditor(type) {
  editingScriptId=null;
  $('title').value=''; $('desc').value=''; $('category').value=type==='protect'?'Sécurité':'Communauté'; $('scriptIcon').value='✨';
  $('code').value=JSON.stringify(type==='protect'?{category:'Sécurité',icon:'🛡️',antiLink:true,antiSpam:true,badWords:[],commands:[]}:{category:'Communauté',icon:'✨',commands:[],antiLink:false,antiSpam:false,badWords:[]},null,2);
  $('scriptFormTitle').textContent='Créer un script'; $('scriptSaveButton').textContent='Créer le script';
}
async function editScript(id) {
  const s=(await api('/scripts')).find(x=>x.id===id);
  if(!s) return say('Script introuvable');
  editingScriptId=id;
  $('title').value=s.title; $('desc').value=s.description; $('category').value=s.content.category||'Communauté'; $('scriptIcon').value=s.content.icon||'✨';
  $('code').value=JSON.stringify(s.content,null,2); $('visibility').value=s.visibility;
  $('scriptFormTitle').textContent='Modifier : '+s.title; $('scriptSaveButton').textContent='Enregistrer les modifications';
  $('scriptFormTitle').scrollIntoView({behavior:'smooth'});
}
async function deleteScript(id) {
  if(!confirm('Supprimer définitivement ce script ?')) return;
  await api('/scripts/'+id,null,'DELETE'); say('Script supprimé'); await show(page);
}
async function publish(type) {
  let content;
  try { content=JSON.parse($('code').value); } catch { return say('La configuration JSON contient une erreur'); }
  content.category=$('category').value.trim(); content.icon=$('scriptIcon').value.trim();
  if(!Array.isArray(content.commands)||content.commands.length>100) return say('Ajoute une liste de 100 commandes maximum');
  const payload={type,content,title:$('title').value.trim(),description:$('desc').value.trim(),visibility:$('visibility').value};
  if(editingScriptId) await api('/scripts/'+editingScriptId,payload,'PUT');
  else await api('/scripts',payload);
  editingScriptId=null; await show(page); say(me.role==='member'?'Script envoyé aux admins':'Script enregistré');
}


async function installLunaria() {
  if(deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt=null;
    return;
  }
  say('Sur Android : ouvre le menu du navigateur puis choisis « Installer l’application » ou « Ajouter à l’écran d’accueil ».');
}
async function updateLunaria() {
  if(!('serviceWorker' in navigator)) return say('Les mises à jour automatiques ne sont pas disponibles dans ce navigateur.');
  try {
    const reg=appServiceWorker || await navigator.serviceWorker.getRegistration('/');
    if(!reg) return say('Le service de mise à jour n’est pas encore prêt. Recharge la page.');
    await reg.update();
    let worker=reg.waiting || reg.installing;
    if(worker && worker.state==='installing') await new Promise(resolve=>worker.addEventListener('statechange',()=>{if(worker.state!=='installing') resolve();},{once:false}));
    if(reg.waiting) {
      reg.waiting.postMessage({type:'SKIP_WAITING'});
      say('Mise à jour prête : rechargement de Lunaria…');
    } else say('Lunaria est à jour. Les prochaines nouveautés seront chargées automatiquement.');
  } catch { say('Impossible de vérifier la mise à jour pour le moment.'); }
}
window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();deferredInstallPrompt=event;});
if('serviceWorker' in navigator) {
  window.addEventListener('load',async()=>{
    try {
      appServiceWorker=await navigator.serviceWorker.register('/sw.js');
      navigator.serviceWorker.addEventListener('controllerchange',()=>location.reload());
    } catch {}
  });
}

if (session) { show('Profil'); refreshNotificationBadge(); notificationTimer = setInterval(refreshNotificationBadge, 30000); }
else auth();
