let session = localStorage.getItem('lunaria') || '';
let me;
let page = 'Profil';
let notificationTimer = null;
let botUptimeTimer = null;
let deferredInstallPrompt = null;
let appServiceWorker = null;
let chatRefreshTimer = null;
let activeChat = null;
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
  let response, data;
  try {
    response = await fetch('/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: session },
      body: body && JSON.stringify(body)
    });
    data = await response.json();
  } catch {
    const message = 'Lunaria ne parvient pas à joindre le serveur. Vérifie ta connexion puis réessaie.';
    say(message);
    throw new Error(message);
  }
  if (response.status === 401) { remember(''); auth(); }
  if (!response.ok) {
    const message = data && data.error ? data.error : 'Une erreur serveur est survenue.';
    say(message);
    throw new Error(message);
  }
  return data;
}

let registrationDraft = null;
function auth() {
  $('nav').innerHTML = '';
  $('view').innerHTML = `<section class="auth-card"><div class="auth-emblem">✦</div><h2>Bienvenue sur Lunaria</h2><p>Ton espace doux pour tes bots et tes scripts.</p>
    <label>Pseudo ou @identifiant<input id="n" autocomplete="username" placeholder="Ton pseudo"></label>
    <label>Mot de passe</label><div class="password-wrap"><input id="p" type="password" autocomplete="current-password"><button class="password-toggle" type="button" aria-label="Afficher le mot de passe" onclick="togglePassword('p', this)">◉</button></div>
    <button class="auth-primary" onclick="enter('login')">Se connecter</button>
    <button class="ghost" onclick="showRegister()">Créer un compte</button></section>`;
}
function showRegister() {
  registrationDraft=null;
  $('view').innerHTML=`<section class="auth-card"><div class="auth-emblem">♡</div><h2>Créer ton compte</h2><p>Crée ton compte directement, sans code envoyé par email.</p>
    <label>Pseudo<input id="regName" maxlength="20" placeholder="3 à 20 caractères"></label>
    <label>Identifiant public @<input id="regHandle" maxlength="32" placeholder="2 à 32 caractères"></label>
    <label>Mot de passe</label><div class="password-wrap"><input id="regPassword" type="password" autocomplete="new-password" minlength="8" maxlength="200" oninput="validateRegistrationPassword()"><button class="password-toggle" type="button" onclick="togglePassword('regPassword', this)">◉</button></div>
    <p id="passwordRules" class="password-rules">8 caractères minimum · 1 majuscule · 1 chiffre · 1 caractère spécial</p>
    <h3>Personnalise ton profil</h3><p>La photo et la bannière sont facultatives.</p>
    <label>Photo de profil<input id="regAvatar" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewProfileFile('regAvatar','regAvatarPreview')"></label><img id="regAvatarPreview" class="upload-preview avatar-preview" alt="Aperçu de la photo" hidden>
    <label>Bannière<input id="regBanner" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewProfileFile('regBanner','regBannerPreview')"></label><img id="regBannerPreview" class="upload-preview banner-preview" alt="Aperçu de la bannière" hidden>
    <label>Bio<textarea id="regBio" maxlength="190" placeholder="Quelques mots sur toi…"></textarea></label>
    <button class="auth-primary" onclick="beginRegistration()">Créer mon compte</button>
    <button class="ghost" onclick="auth()">Retour à la connexion</button></section>`;
}
function validateRegistrationPassword() {
  const value=$('regPassword')?.value||'';
  const valid=value.length>=8 && /[A-Z]/.test(value) && /[0-9]/.test(value) && /[^A-Za-z0-9]/.test(value);
  const hint=$('passwordRules');
  if(hint) hint.textContent=valid?'Mot de passe conforme.':'8 caractères minimum · 1 majuscule · 1 chiffre · 1 caractère spécial';
  return valid;
}
async function beginRegistration() {
  try {
    const password=$('regPassword').value;
    if(!validateRegistrationPassword()) return say('Le mot de passe doit contenir 8 caractères minimum, une majuscule, un chiffre et un caractère spécial.');
    const avatar=await readProfileImage('regAvatar',480,480);
    const banner=await readProfileImage('regBanner',1280,480);
    const payload={name:$('regName').value.trim(),handle:$('regHandle').value.trim(),password,avatar,banner,bio:$('regBio').value.trim()};
    const data=await api('/register',payload);
    registrationDraft=null;
    remember(data.session);
    await show('Profil');
  } catch(error) { say(error.message || 'Impossible de créer le compte.'); }
}
function readProfileImage(inputId, maxWidth, maxHeight) {
  const file=$(inputId)?.files?.[0];
  if(!file) return Promise.resolve('');
  if(!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size>12*1024*1024) return Promise.reject(new Error('Choisis une image JPG, PNG ou WebP de moins de 12 Mo.'));
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(new Error('Impossible de lire cette image.'));
    reader.onload=()=>{
      const img=new Image();
      img.onerror=()=>reject(new Error('Image invalide.'));
      img.onload=()=>{
        const scale=Math.min(1,maxWidth/img.width,maxHeight/img.height), canvas=document.createElement('canvas');
        canvas.width=Math.max(1,Math.round(img.width*scale)); canvas.height=Math.max(1,Math.round(img.height*scale));
        canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
        resolve(canvas.toDataURL('image/webp',0.72));
      };
      img.src=reader.result;
    };
    reader.readAsDataURL(file);
  });
}
async function previewProfileFile(inputId,previewId) {
  try {
    const data=await readProfileImage(inputId,previewId.toLowerCase().includes('banner')?1600:512,previewId.toLowerCase().includes('banner')?600:512);
    if(data) { $(previewId).src=data; $(previewId).hidden=false; say('Aperçu de l’image prêt.'); }
  } catch(error) { say(error.message); }
}
async function enter(kind) {
  const data = await api('/login', { name: $('n').value.trim(), password: $('p').value });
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
  if(chatRefreshTimer){clearInterval(chatRefreshTimer);chatRefreshTimer=null;}
  activeChat=null;
  page = next;
  if(next!=='Bots' && botUptimeTimer){clearInterval(botUptimeTimer);botUptimeTimer=null;}
  me = await api('/me');
  $('credit').textContent = me.credit;
  try { const brand=await api('/branding'); document.title=brand.name||'Lunaria'; const logo=document.querySelector('.brand-mark img'); if(logo)logo.src=brand.icon+'?v=1'; if(brand.background)$('wallpaper').style.backgroundImage='url("'+brand.background+'")'; } catch {}
  // Le logo officiel reste réservé à l'identité de l'application ; le fond est indépendant.
  $('nav').innerHTML = ['Profil', 'Bots', 'Amis', 'GitHub', 'Scripts', 'Protection', 'Paramètres']
    .map(t => `<button type="button" class="${t === page ? 'active' : ''}" aria-current="${t === page ? 'page' : 'false'}" onclick="show('${t}')">${t}</button>`).join('');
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
  if(chatRefreshTimer){clearInterval(chatRefreshTimer);chatRefreshTimer=null;}
  activeChat={id,name};
  const data = await api(`/messages/${id}`);
  $('view').innerHTML = `
    <section class="chat-head"><button class="ghost" onclick="show('Amis')">← Amis</button><h2>${esc(name)}</h2><small>Conversation privée entre amis · actualisation automatique</small></section>
    <section class="private-chat" id="chatMessages">
      ${data.messages.map(m => `<div class="message ${m.senderId === me.id ? 'mine' : ''}" data-message-id="${m.id}"><p>${esc(m.body)}</p><small>${new Date(m.createdAt).toLocaleString()}</small></div>`).join('') || '<p>Début de votre conversation.</p>'}
    </section>
    <section class="chat-compose"><textarea id="messageBody" rows="2" maxlength="2000" placeholder="Écris un message privé…" onkeydown="if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();sendMessage(${id}, '${esc(name)}')}"></textarea>
      <div class="chat-actions"><small>Ctrl + Entrée pour envoyer</small><button onclick="sendMessage(${id}, '${esc(name)}')">Envoyer</button></div></section>`;
  const box=$('chatMessages'); if(box) box.scrollTop=box.scrollHeight;
  chatRefreshTimer=setInterval(()=>refreshChatMessages(id),6000);
}
async function refreshChatMessages(id) {
  if(!activeChat || activeChat.id!==id || page!=='Amis' && !document.getElementById('chatMessages')) return;
  try {
    const data=await api(`/messages/${id}`);
    const box=$('chatMessages'); if(!box) return;
    const latest=Number(box.lastElementChild?.dataset?.messageId||0);
    const newest=data.messages.length?data.messages[data.messages.length-1].id:0;
    if(newest<=latest) return;
    const nearBottom=box.scrollHeight-box.scrollTop-box.clientHeight<90;
    const draft=$('messageBody')?.value||'';
    box.innerHTML=data.messages.map(m=>`<div class="message ${m.senderId===me.id?'mine':''}" data-message-id="${m.id}"><p>${esc(m.body)}</p><small>${new Date(m.createdAt).toLocaleString()}</small></div>`).join('');
    if(nearBottom) box.scrollTop=box.scrollHeight;
    if($('messageBody')) $('messageBody').value=draft;
  } catch {}
}
async function sendMessage(id, name) {
  const body = $('messageBody').value.trim();
  if (!body) return;
  await api(`/messages/${id}`, { body });
  await openChat(id, name);
}

async function profile() {
  $('view').innerHTML = `<section class="profile">
    <div class="banner" id="banner" style="background-color:#e9e5ee"></div>
    <div class="body">${me.avatar ? `<img class="avatar" src="${esc(me.avatar)}" alt="Photo de profil">` : '<div class="avatar avatar-empty" aria-label="Aucune photo de profil"></div>'}
    <h2>${esc(me.name)}</h2><p class="profile-handle">@${esc(me.handle||me.name)}</p><span class="badge">${esc(me.role)}</span><p>${esc(me.bio || 'Bienvenue sur Lunaria.')}</p>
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
  $('view').innerHTML = `
    <section class="settings-hero">
      <span class="badge">ESPACE PERSONNEL</span>
      <h2>Paramètres</h2>
      <p>Gère ton profil, la sécurité de ton compte et le fonctionnement de Lunaria depuis un seul endroit.</p>
    </section>
    <section class="settings-section">
      <div class="settings-heading"><span class="settings-icon">✦</span><div><h2>Profil public</h2><p>Les informations visibles par les autres membres.</p></div></div>
      ${field('name', 'Pseudo', me.name)}
      ${field('handle', 'Identifiant public @', me.handle||me.name)}
      ${field('bio', 'Présentation', me.bio)}
      <label>Photo de profil<input id="avatarFile" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewProfileFile('avatarFile','avatarPreview')"></label>
      <img id="avatarPreview" class="upload-preview avatar-preview" src="${esc(me.avatar||'')}" alt="Aperçu de la photo de profil" ${me.avatar?'':'hidden'}>
      <label>Bannière<input id="bannerFile" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewProfileFile('bannerFile','bannerPreview')"></label>
      <img id="bannerPreview" class="upload-preview banner-preview" src="${esc(me.banner||'')}" alt="Aperçu de la bannière" ${me.banner?'':'hidden'}>
      <button class="auth-primary" onclick="saveProfile()">Enregistrer le profil</button>
    </section>
    <section class="settings-section">
      <div class="settings-heading"><span class="settings-icon">↻</span><div><h2>Application et sauvegardes</h2><p>Mises à jour et protection de tes informations.</p></div></div>
      <div class="settings-action"><div><strong>Notifications</strong><small>Demandes d’amis et messages reçus.</small></div><button class="ghost notification-button" type="button" onclick="showNotifications()">Ouvrir <span id="notificationCount" hidden></span></button></div>
      <div class="settings-action"><div><strong>Installer Lunaria</strong><small>Ajouter Lunaria à ton écran d’accueil.</small></div><button class="ghost" type="button" onclick="installLunaria()">Installer</button></div>
      <div class="settings-action"><div><strong>Mises à jour</strong><small>Charger la dernière version du site et de l’application.</small></div><button class="ghost" type="button" onclick="updateLunaria()">Vérifier</button></div>
      <div class="settings-backup">
        <strong>Sauvegarde du profil</strong>
        <p>Cette sauvegarde contient ton pseudo, ta bio, ta photo, ta bannière et tes couleurs. Elle ne contient pas les mots de passe, les sessions ni les jetons des bots. Les comptes et les données partagées restent stockés sur le serveur.</p>
        <button class="auth-primary" type="button" onclick="downloadProfileBackup()">Télécharger ma sauvegarde</button>
        <label>Restaurer une sauvegarde de profil<input type="file" accept="application/json,.json" onchange="restoreProfileBackup(this)"></label>
      </div>
    </section>
    <section class="settings-section">
      <div class="settings-heading"><span class="settings-icon">⌑</span><div><h2>Sécurité du compte</h2><p>Garde ton compte protégé avec un mot de passe solide.</p></div></div>
      <label>Mot de passe actuel</label><div class="password-wrap"><input id="current" type="password" autocomplete="current-password"><button class="password-toggle" type="button" onclick="togglePassword('current', this)" aria-label="Afficher le mot de passe">◉</button></div>
      <label>Nouveau mot de passe</label><div class="password-wrap"><input id="next" type="password" autocomplete="new-password" minlength="8"><button class="password-toggle" type="button" onclick="togglePassword('next', this)" aria-label="Afficher le mot de passe">◉</button></div>
      <p class="password-rules">8 caractères minimum · 1 majuscule · 1 chiffre · 1 caractère spécial</p>
      <button onclick="savePassword()">Changer le mot de passe</button>
    </section>` +
  (me.role === 'owner' ? `<section class="settings-section owner-settings">
    <div class="settings-heading"><span class="settings-icon">◆</span><div><h2>Administration Owner</h2><p>Outils réservés au propriétaire de Lunaria.</p></div></div>
    <button class="auth-primary" onclick="ownerConsole()">Ouvrir le centre de contrôle Owner</button>${field('member', 'Pseudo du membre', '')}
    <div class="settings-action"><div><strong>Rôle administrateur</strong><small>Autoriser un membre à gérer la communauté.</small></div><button class="ok" onclick="setRole(true)">Nommer admin</button></div>
    <button class="ghost" onclick="setRole(false)">Retirer les droits admin</button>
  </section>` : '') +
  `<section class="settings-footer">
    <button class="ghost" onclick="show('Bots')">Gérer mes bots</button>
    <button class="ghost" onclick="logout()">Se déconnecter</button>
  </section>`;
}

async function ownerConsole() {
  if(me?.role!=='owner') return say('Réservé à l’Owner.');
  try {
    const data=await api('/owner/console'); const b=data.branding||{}, p=data.protection||{};
    $('view').innerHTML='<section class="settings-hero"><span class="badge">OWNER</span><h2>Centre de contrôle</h2><p>Personnalise Lunaria, surveille les protections et gère les sauvegardes sans manipuler de fichiers.</p></section>' +
      '<section class="settings-section"><div class="settings-heading"><span class="settings-icon">✦</span><div><h2>Identité visuelle</h2><p>Fond et icône de l’application.</p></div></div>' +
      '<label>Nom de l’application<input id="ownerAppName" maxlength="32" value="'+esc(b.name||'Lunaria')+'"></label>' +
      '<label>Icône de l’application<input id="ownerIconFile" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewOwnerImage(\'ownerIconFile\',\'ownerIconPreview\')"></label><img id="ownerIconPreview" class="owner-image-preview" src="'+esc(b.icon||'/branding/icon')+'" alt="Aperçu de l’icône">' +
      '<label>Fond de l’application<input id="ownerBackgroundFile" type="file" accept="image/png,image/jpeg,image/webp" onchange="previewOwnerImage(\'ownerBackgroundFile\',\'ownerBackgroundPreview\')"></label><img id="ownerBackgroundPreview" class="owner-background-preview" '+(b.background?'src="'+esc(b.background)+'"':'hidden')+' alt="Aperçu du fond">' +
      '<button class="auth-primary" onclick="saveOwnerAppearance()">Enregistrer l’apparence</button></section>' +
      '<section class="settings-section"><div class="settings-heading"><span class="settings-icon">🛡</span><div><h2>Protection</h2><p>Détecter les arrivées massives et les comptes bots.</p></div></div>' +
      '<label class="owner-toggle"><input id="ownerAntiRaid" type="checkbox" '+(p.antiRaid?'checked':'')+'> Détection des arrivées massives</label>' +
      '<label class="owner-toggle"><input id="ownerAntiBot" type="checkbox" '+(p.antiBot?'checked':'')+'> Alerte lors de l’arrivée de comptes bots</label>' +
      '<label>Seuil d’arrivées<input id="ownerRaidLimit" type="number" min="3" max="30" value="'+(p.joinLimit||8)+'"></label><label>Fenêtre de détection (secondes)<input id="ownerRaidWindow" type="number" min="5" max="120" value="'+(p.windowSeconds||20)+'"></label>' +
      '<p class="settings-note">Lunaria envoie une alerte dans le salon système lorsqu’un pic d’arrivées est détecté. Les comptes bots déclenchent une alerte et ne reçoivent pas le message de bienvenue. Aucun membre n’est expulsé automatiquement.</p><button onclick="saveOwnerProtection()">Enregistrer la protection</button></section>' +
      '<section class="settings-section"><div class="settings-heading"><span class="settings-icon">↻</span><div><h2>Sauvegardes automatiques</h2><p>Comptes et données Lunaria.</p></div></div>' +
      '<p>Les sauvegardes incluent profils, comptes, amis, messages, scripts, réglages et jetons de bots chiffrés. Les mots de passe restent hachés.</p>' +
      '<label>Fréquence<select id="ownerBackupInterval"><option value="1" '+(data.intervalHours===1?'selected':'')+'>Toutes les heures</option><option value="6" '+((data.intervalHours||6)===6?'selected':'')+'>Toutes les 6 heures</option><option value="12" '+(data.intervalHours===12?'selected':'')+'>Toutes les 12 heures</option><option value="24" '+(data.intervalHours===24?'selected':'')+'>Toutes les 24 heures</option></select></label>' +
      '<div class="backup-status"><strong>'+data.backups.length+' sauvegarde(s) conservée(s)</strong><small>'+(data.backups[0]?'Dernière sauvegarde : '+new Date(data.backups[0].createdAt).toLocaleString():'Aucune sauvegarde')+'</small><small>'+(data.storage==='ephemeral'?'Attention : stockage temporaire, les sauvegardes peuvent disparaître lors d’un redéploiement.':'Stockage configuré.')+'</small></div>' +
      '<div class="owner-actions"><button class="auth-primary" onclick="saveOwnerBackupSettings()">Enregistrer la fréquence</button><button onclick="createOwnerBackup()">Créer une sauvegarde maintenant</button><button class="ghost" onclick="restoreLatestOwnerBackup()">Restaurer la plus récente</button></div></section>' +
      '<section class="settings-footer"><button class="ghost" onclick="show(\'Paramètres\')">Retour aux paramètres</button></section>';
  } catch(e) { say(e.message||'Impossible de charger le centre Owner.'); }
}
async function previewOwnerImage(inputId,previewId) { try { const data=await readProfileImage(inputId,previewId==='ownerBackgroundPreview'?1600:512,previewId==='ownerBackgroundPreview'?1000:512); if(data){$(previewId).src=data;$(previewId).hidden=false;} } catch(e){say(e.message);} }
async function saveOwnerAppearance() {
  try { const current=await api('/owner/console'); const icon=await readProfileImage('ownerIconFile',512,512); const background=await readProfileImage('ownerBackgroundFile',1600,1000);
    await api('/owner/console',{branding:{name:$('ownerAppName').value.trim(),icon:icon||current.branding.icon,background:background||current.branding.background},protection:current.protection,intervalHours:current.intervalHours},'PUT');
    document.title=$('ownerAppName').value.trim()||'Lunaria'; const logo=document.querySelector('.brand-mark img'); if(logo)logo.src='/branding/icon?v='+Date.now(); if(background)$('wallpaper').style.backgroundImage='url("'+background+'")'; if(icon){const f=document.querySelector('link[rel="icon"]');if(f)f.href='/branding/icon?v='+Date.now();}
    say('Apparence enregistrée.');
  } catch(e){say(e.message||'Impossible de sauvegarder l’apparence.');}
}
async function saveOwnerProtection() { try { const current=await api('/owner/console'); await api('/owner/console',{branding:current.branding,protection:{antiRaid:$('ownerAntiRaid').checked,antiBot:$('ownerAntiBot').checked,joinLimit:Number($('ownerRaidLimit').value),windowSeconds:Number($('ownerRaidWindow').value)},intervalHours:current.intervalHours},'PUT');say('Réglages de protection enregistrés.'); } catch(e){say(e.message||'Erreur de protection.');} }
async function saveOwnerBackupSettings() { try { const current=await api('/owner/console'); await api('/owner/console',{branding:current.branding,protection:current.protection,intervalHours:Number($('ownerBackupInterval').value)},'PUT');say('Fréquence de sauvegarde enregistrée.'); } catch(e){say(e.message||'Erreur de sauvegarde.');} }
async function createOwnerBackup() { try { const r=await api('/owner/backups',{});say(r.ok?'Sauvegarde créée : '+r.name:r.message||'Sauvegarde impossible');await ownerConsole(); } catch(e){say(e.message||'Sauvegarde impossible.');} }
async function restoreLatestOwnerBackup() { if(!confirm('Restaurer la sauvegarde la plus récente ? Les données actuelles seront remplacées.'))return;try{await api('/owner/backups/restore-latest',{});remember('');say('Restauration terminée. Reconnecte-toi.');location.reload();}catch(e){say(e.message||'Restauration impossible.');} }
async function downloadProfileBackup() {
  try {
    const backup = await api('/profile/export');
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'lunaria-profile-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    say('Sauvegarde du profil téléchargée. Conserve ce fichier en lieu sûr.');
  } catch (error) {
    say(error.message || 'Impossible de télécharger la sauvegarde.');
  }
}

async function restoreProfileBackup(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  try {
    if (file.size > 6 * 1024 * 1024) throw new Error('Fichier de sauvegarde trop volumineux.');
    const backup = JSON.parse(await file.text());
    const profile = backup && backup.profile;
    if (backup.format !== 'lunaria-profile-v1' || !profile || typeof profile !== 'object') {
      throw new Error('Ce fichier ne correspond pas à une sauvegarde de profil Lunaria.');
    }
    if (typeof profile.name !== 'string' || typeof profile.handle !== 'string') {
      throw new Error('La sauvegarde ne contient pas les informations de profil requises.');
    }
    if (typeof profile.avatar === 'string' && profile.avatar.length > 3800000) {
      throw new Error('La photo de profil de cette sauvegarde est trop volumineuse.');
    }
    if (typeof profile.banner === 'string' && profile.banner.length > 3800000) {
      throw new Error('La bannière de cette sauvegarde est trop volumineuse.');
    }
    $('name').value = profile.name;
    $('handle').value = profile.handle;
    $('bio').value = typeof profile.bio === 'string' ? profile.bio : '';
    me = {
      ...me,
      avatar: typeof profile.avatar === 'string' ? profile.avatar : '',
      banner: typeof profile.banner === 'string' ? profile.banner : '',
      color1: /^#[0-9a-fA-F]{6}$/.test(profile.color1) ? profile.color1 : me.color1,
      color2: /^#[0-9a-fA-F]{6}$/.test(profile.color2) ? profile.color2 : me.color2,
      background: typeof profile.background === 'string' ? profile.background : me.background
    };
    const avatarPreview = $('avatarPreview');
    const bannerPreview = $('bannerPreview');
    avatarPreview.src = me.avatar;
    avatarPreview.hidden = !me.avatar;
    bannerPreview.src = me.banner;
    bannerPreview.hidden = !me.banner;
    say('Sauvegarde chargée. Vérifie les champs puis clique sur « Enregistrer mon profil ».');
  } catch (error) {
    say(error.message || 'Impossible de lire cette sauvegarde.');
  } finally {
    input.value = '';
  }
}

async function saveProfile() {
  const button=document.querySelector('#view button.auth-primary');
  if(button) { button.disabled=true; button.textContent='Enregistrement…'; }
  try {
    const avatar=await readProfileImage('avatarFile',480,480);
    const banner=await readProfileImage('bannerFile',1280,480);
    const body={
      name:$('name').value.trim(),
      handle:$('handle').value.trim().replace(/^@/,'').toLowerCase(),
      bio:$('bio').value.trim(),
      avatar:avatar||me.avatar||'',
      banner:banner||me.banner||'',
      color1:me.color1||'#b9a6e0',
      color2:me.color2||'#f4b6c8',
      background:me.background||''
    };
    await api('/profile',body,'PUT');
    me=await api('/me');
    await profile();
    say('Profil enregistré sur ton compte.');
  } catch(error) {
    say(error.message || 'Impossible d’enregistrer le profil. Vérifie les champs et réessaie.');
  } finally {
    if(button) { button.disabled=false; button.textContent='Enregistrer mon profil'; }
  }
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
  (list.map(s=>`<section><div class="bot-slot-head"><span class="badge">${esc(s.content.category||s.type)}${s.title==='Lunaria Protect' && !(s.content.commands||[]).length?' · Protections configurables': ' · '+(s.content.commands?.length||0)+'/100'}</span><span>${s.visibility==='private'?'Privé':s.approved?'Communauté':'En attente'}</span></div><h3>${esc(s.content.icon||'✨')} ${esc(s.title)}</h3><p>${esc(s.description)}<br>Par ${esc(s.author)}</p>
    <details><summary>Afficher les commandes et descriptions</summary>${(s.content.commands||[]).map(c=>`<details class="command-detail"><summary>!${esc(c.name)} — ${esc(c.description||'Sans description')}</summary><p>${esc(c.question||'')}</p><p><strong>Réponse :</strong> ${esc(c.reply)}</p></details>`).join('')||'<p>Aucune commande dans ce pack.</p>'}<details><summary>Options de protection</summary><pre>${esc(JSON.stringify({antiLink:s.content.antiLink,antiSpam:s.content.antiSpam,badWords:s.content.badWords},null,2))}</pre></details></details>
    ${s.author===me.name?'<button onclick="editScript('+s.id+')">Modifier</button><button class="ghost" onclick="deleteScript('+s.id+')">Supprimer</button>':''}
    ${s.approved?'<button onclick="show(\'Bots\')">Associer à un bot</button>':''}
    ${staff&&!s.approved?'<button class="ok" onclick="review('+s.id+',true)">Approuver</button><button class="ghost" onclick="review('+s.id+',false)">Refuser</button>':''}
  </section>`).join('')||'<section>Aucun script pour le moment.</section>')+
  `<section><h2 id="scriptFormTitle">Créer un script</h2><p>Éditeur structuré : les commandes restent des réponses textuelles, le code importé n’est jamais exécuté.</p>
    ${field('title','Titre','')}${field('desc','Description','')}${field('category','Catégorie',type==='protect'?'Sécurité':'Communauté')}${field('scriptIcon','Icône (emoji)','✨')}
    <label>Commandes JSON (100 maximum)<textarea id="code" rows="12" placeholder=""></textarea></label>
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
  $('code').value='';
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
