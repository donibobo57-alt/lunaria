let session = localStorage.getItem('lunaria') || '';
let me;
let page = 'Profil';
let notificationTimer = null;
let botUptimeTimer = null;
let deferredInstallPrompt = null;
let appServiceWorker = null;
let appBrandingCache = null;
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
  if (response.status === 401) { auth(true); }
  if (!response.ok) {
    const message = data && data.error ? data.error : 'Une erreur serveur est survenue.';
    say(message);
    throw new Error(message);
  }
  return data;
}

let registrationDraft = null;
function auth(sessionUnavailable = false) {
  const topActions=document.querySelector('.top-actions');
  if(topActions) topActions.hidden=true;
  $('nav').innerHTML = '';
  $('view').innerHTML = `<section class="auth-card"><div class="auth-emblem">✦</div><h2>Bienvenue sur Lunaria</h2><p>Ton espace doux pour tes bots et tes scripts.</p>${sessionUnavailable && session ? '<p class="auth-session-note">Ta dernière session est conservée sur cet appareil. Après une mise à jour ou un redémarrage, recharge Lunaria pour retrouver ton compte. Si ta session a réellement expiré, reconnecte-toi.</p>' : ''}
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
  $('view').innerHTML = `<section><div class="bot-slot-head"><h2>Notifications</h2><button class="ghost" onclick="markAllNotificationsRead()">Tout marquer comme lu</button></div><p>Activité de ton compte et alertes Lunaria.</p></section>` +
    (data.notifications.map(n => `<section class="notification-row ${n.readAt ? 'is-read' : 'is-unread'}"><div class="bot-slot-head"><strong>${esc(n.title)}</strong><small>${new Date(n.createdAt).toLocaleString()}</small></div><p>${esc(n.body)}</p>${n.readAt ? '' : `<button onclick="openNotification(${n.id})">Marquer comme lu</button>`}</section>`).join('') || '<section>Aucune notification pour le moment.</section>');
}
async function openNotification(id) {
  await api('/notifications/read', { id });
  await refreshNotificationBadge();
  await showNotifications();
}
async function markAllNotificationsRead() {
  await api('/notifications/read-all', {});
  await refreshNotificationBadge();
  await showNotifications();
}

async function show(next) {
  if(next!=='GitHub') disposeGithubEditor();
  page = next;
  if(next!=='Bots' && botUptimeTimer){clearInterval(botUptimeTimer);botUptimeTimer=null;}
  me = await api('/me');
  const topActions=document.querySelector('.top-actions');
  if(topActions) topActions.hidden=false;
  $('credit').textContent = me.credit;
  try { if(!appBrandingCache) appBrandingCache=await api('/branding'); const brand=appBrandingCache; document.title=brand.name||'Lunaria'; const brandTitle=document.querySelector('.brand h1'); if(brandTitle)brandTitle.textContent=brand.name||'Lunaria'; const logo=document.querySelector('.brand-mark img'); if(logo)logo.src=brand.icon+'?v=1'; if(brand.background)$('wallpaper').style.backgroundImage='url("'+brand.background+'")'; } catch {}
  // Le logo officiel reste réservé à l'identité de l'application ; le fond est indépendant.
  $('nav').innerHTML = ['Profil', 'Créateurs', 'Bots', 'GitHub', 'Scripts', 'Protection', 'Paramètres']
    .map(t => `<button type="button" class="${t === page ? 'active' : ''}" aria-current="${t === page ? 'page' : 'false'}" onclick="show('${t}')">${t}</button>`).join('');
  if (page === 'Profil') await profile();
  else if (page === 'Créateurs') await creatorDirectory();
  else if (page === 'GitHub') await githubPage();
  else if (page === 'Bots') await botsPage();
  else if (page === 'Paramètres') settings();
  else await shop(page === 'Protection' ? 'protect' : 'bot');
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
      <button class="ghost" onclick="restartBot(${b.slot})">↻ Redémarrer le bot</button>
      <button class="ghost" onclick="removeBot(${b.slot})">Supprimer ce bot</button>`
      : `<h3>Ajouter un bot à cet emplacement</h3><label>Jeton du bot Discord<input id="botToken${b.slot}" type="password" autocomplete="off" placeholder="Jeton du bot (stocké chiffré)"></label>
      <button onclick="connectBot(${b.slot})">Connecter ce bot</button>`}
    <button class="ghost" onclick="showCustomBotScripts(${b.slot})">Scripts JavaScript</button>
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
async function restartBot(slot) {
  try { const result=await api('/bots/'+slot+'/restart',{}); say('Bot redémarré : '+(result.tag||'connexion en cours')); await botsPage(); }
  catch(error) { say(error.message||'Impossible de redémarrer le bot.'); }
}
async function removeBot(slot) {
  if(!confirm('Supprimer ce bot et ses associations de scripts ?')) return;
  await api('/bots/'+slot,null,'DELETE');
  say('Bot supprimé');
  await botsPage();
}
let editingCustomScriptId=null;
function customScriptTemplate() {
  return 'module.exports = {\n  "commands": [\n    { "name": "ping", "description": "Vérifie que le bot répond", "prefix": "!", "reply": "Pong !" },\n    { "name": "salut", "description": "Salue les membres", "prefix": "?", "reply": "Salut ! Bienvenue sur le serveur." }\n  ]\n};';
}
async function showCustomBotScripts(slot,terminal='') {
  editingCustomScriptId=null;
  const [list,slots]=await Promise.all([api('/bots/'+slot+'/custom-scripts'),api('/bots')]);
  const bot=slots.find(x=>x.slot===slot);
  $('view').innerHTML=`<section><button class="ghost" onclick="show('Bots')">← Mes bots</button><h2>Scripts JavaScript</h2><p>Bot sélectionné : <strong>${esc(bot?.tag||('Emplacement '+slot))}</strong> · ${bot?.online?'Connecté':'Hors ligne'}</p><p>Limite : 10 000 caractères pour un script associé à un bot (usage privé).</p></section>`+
  (list.map(s=>`<section class="custom-script-card"><div class="bot-slot-head"><strong>${esc(s.title)}</strong><span class="badge">${s.commandCount} commandes</span></div><p>${s.charCount} caractères · ${s.enabled?'Activé':'Désactivé'}</p><button onclick="editCustomBotScript(${slot},${s.id})">Modifier</button><button class="ghost" onclick="deleteCustomBotScript(${slot},${s.id})">Supprimer</button></section>`).join('')||'<section>Aucun script JavaScript associé à ce bot.</section>')+
  `<section><h3 id="customScriptTitle">Créer un script</h3><label>Nom du script<input id="customScriptName" maxlength="60" placeholder="Ex. Commandes de bienvenue"></label><label>Importer un fichier .js ou .json<input id="customScriptFile" type="file" accept=".js,.json,application/json,text/javascript" onchange="loadCustomScriptFile(event)"></label><label>Code JavaScript / JSON<textarea id="customJsCode" rows="13" spellcheck="false" oninput="updateSlashCommandPreview()"></textarea></label><div id="slashCommandPreview" class="custom-terminal" role="status">Aucune commande détectée pour le moment.</div><p>Tu peux coller le code ou importer un fichier. Format accepté : JSON ou module.exports = {"commands":[{"name":"ping","prefix":"slash","reply":"Pong !"}]};. Si le nom commence par /, Lunaria détecte automatiquement le mode slash. Les noms slash suivent les règles Discord : lettres minuscules, chiffres, tirets et tirets bas (pas de @). Le JavaScript arbitraire n’est jamais exécuté sur le serveur partagé.</p><button class="ghost" onclick="checkCustomBotScript(${slot})">Vérifier le code</button><button onclick="saveCustomBotScript(${slot})">Enregistrer et associer au bot</button><div id="customTerminal" class="custom-terminal" role="status">${esc(terminal||'En attente de vérification…')}</div></section>`;
  $('customJsCode').value=customScriptTemplate();
  updateSlashCommandPreview();
}
async function loadCustomScriptFile(event) {
  const file=event.target.files?.[0];
  if(!file) return;
  if(file.size>150000) { say('Fichier trop volumineux (150 Ko maximum).'); event.target.value=''; return; }
  try {
    const source=await file.text();
    $('customJsCode').value=source;
    updateSlashCommandPreview();
    say('Fichier '+file.name+' chargé. Vérifie-le avant de l’enregistrer.');
  } catch(error) { say('Impossible de lire ce fichier.'); }
}
function updateSlashCommandPreview() {
  const node=$('slashCommandPreview'), source=$('customJsCode')?.value||'';
  if(!node) return;
  const matches=[...source.matchAll(/(?:["']?name["']?)\s*:\s*["'](\/?[a-zA-Z0-9_@-]{1,40})["']/g)];
  const commands=[];
  for(const match of matches) {
    const raw=match[1], slash=raw.startsWith('/');
    const name=raw.replace(/^\/+/, '').toLowerCase();
    if(!name) continue;
    const prefixMatch=source.slice(Math.max(0,match.index-180),match.index+260).match(/(?:["']?prefix["']?)\s*:\s*["'](slash|!|\?|none)["']/);
    const prefix=prefixMatch?.[1]||(slash?'slash':'!');
    const display=prefix==='slash'?'/'+name:prefix==='none'?name:prefix+name;
    if(!commands.includes(display)) commands.push(display);
  }
  node.textContent=commands.length?'Commandes détectées : '+commands.slice(0,100).join(' · '):'Aucune commande détectée. Vérifie le format name / prefix.';
}
async function checkCustomBotScript(slot) {
  const terminal=$('customTerminal'); terminal.className='custom-terminal'; terminal.textContent='Vérification de la syntaxe JavaScript…';
  try {
    const result=await api('/bots/'+slot+'/custom-scripts/check',{source:$('customJsCode').value});
    terminal.className='custom-terminal terminal-ready';
    terminal.textContent='✓ Syntaxe JavaScript valide\n✓ '+result.commandCount+' commande(s) détectée(s)\n✓ '+result.charCount+' / '+result.limit+' caractères\n'+(result.online?'✓ BOT READY — '+result.botName:'! Code valide — bot hors ligne');
  } catch(error) { terminal.className='custom-terminal terminal-error'; terminal.textContent='✕ ERREUR\n'+error.message; }
}
async function saveCustomBotScript(slot) {
  const title=$('customScriptName').value.trim(), source=$('customJsCode').value, terminal=$('customTerminal');
  if(!title) return say('Donne un nom à ton script.');
  terminal.className='custom-terminal'; terminal.textContent='Validation et association au bot…';
  try {
    const payload={title,source};
    const result=editingCustomScriptId?await api('/bots/'+slot+'/custom-scripts/'+editingCustomScriptId,payload,'PUT'):await api('/bots/'+slot+'/custom-scripts',payload);
    editingCustomScriptId=null; await showCustomBotScripts(slot,result.status);
    const node=$('customTerminal'); node.className='custom-terminal terminal-ready';
    node.textContent='✓ Script enregistré\n✓ '+result.commandCount+' commande(s)\n'+result.charCount+' / '+result.limit+' caractères\n'+result.status;
  } catch(error) { terminal.className='custom-terminal terminal-error'; terminal.textContent='✕ ERREUR\n'+error.message; }
}
async function editCustomBotScript(slot,id) {
  const item=(await api('/bots/'+slot+'/custom-scripts')).find(x=>x.id===id);
  if(!item) return say('Script introuvable.');
  await showCustomBotScripts(slot); editingCustomScriptId=id;
  $('customScriptName').value=item.title; $('customJsCode').value=item.source;
  $('customScriptTitle').textContent='Modifier : '+item.title;
  updateSlashCommandPreview();
  $('customJsCode').scrollIntoView({behavior:'smooth',block:'center'});
}
async function deleteCustomBotScript(slot,id) {
  if(!confirm('Supprimer ce script JavaScript ?')) return;
  await api('/bots/'+slot+'/custom-scripts/'+id,null,'DELETE'); say('Script supprimé.');
  await showCustomBotScripts(slot);
}

async function showBotScripts(slot) {
  const list=await api('/bots/'+slot+'/scripts');
  $('view').innerHTML=`<section><button class="ghost" onclick="show('Bots')">← Mes bots</button><h2>Scripts du bot ${slot}</h2><p>Choisis les configurations actives pour cet emplacement.</p><button class="ghost" onclick="showCustomBotScripts(${slot})">Créer un script JavaScript pour ce bot</button></section>`+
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
let githubOpenFile = null;
let githubMonacoEditor = null;
function disposeGithubEditor(){if(githubMonacoEditor){githubMonacoEditor.dispose();githubMonacoEditor=null;}}
async function githubPage() {
  $('view').innerHTML = `<section><h2>Espace GitHub</h2><p>Connecte ton compte GitHub pour ouvrir tes dépôts privés ou publics, modifier les fichiers et enregistrer chaque changement sous forme de commit.</p><div id="githubConnection"><p>Vérification de la connexion…</p></div><label>URL ou nom du dépôt<input id="ghRepo" placeholder="proprietaire/nom-du-depot"></label><button onclick="openGithubRepo()">Ouvrir le projet</button></section><div id="githubBrowser"></div>`;
  try { const state=await api('/github/connection'); renderGithubConnection(state); } catch(error) { const n=$('githubConnection'); if(n)n.textContent=error.message; }
}
function renderGithubConnection(state) {
  const target=$('githubConnection'); if(!target)return;
  target.innerHTML=state.connected
    ? '<p class="github-connected">✓ GitHub connecté : <strong>'+esc(state.login)+'</strong></p><button class="ghost" onclick="disconnectGithub()">Déconnecter GitHub</button>'
    : '<label>Jeton GitHub personnel<input id="githubToken" type="password" autocomplete="off" placeholder="ghp_… ou github_pat_…"></label><p class="hint">Crée un jeton à accès limité sur GitHub avec la permissions « Contents : Read and write » et « Pull requests : Read and write » pour les dépôts que tu veux gérer. Le jeton est chiffré côté serveur et n’est jamais réaffiché.</p><button onclick="connectGithub()">Connecter GitHub</button>';
}
async function connectGithub() {
  const token=$('githubToken')?.value.trim(); if(!token)return say('Colle ton jeton GitHub.');
  try { const state=await api('/github/connection',{token}); renderGithubConnection(state); say('GitHub connecté : '+state.login); }
  catch(error) { say(error.message); }
}
async function disconnectGithub() {
  if(!confirm('Déconnecter GitHub de ton compte Lunaria ?'))return;
  await api('/github/connection',null,'DELETE'); githubRepoState=null; githubOpenFile=null; await githubPage(); say('GitHub déconnecté.');
}
async function openGithubRepo(path = '', branchOverride = '') {
  disposeGithubEditor();
  const input=$('ghRepo');
  const raw=input ? input.value.trim() : (githubRepoState ? githubRepoState.fullName : '');
  const match=raw.match(/(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i);
  if(!match) return say('Entre un dépôt au format propriétaire/nom');
  const owner=match[1], name=match[2].replace(/\.git$/i,'');
  try {
    const meta=await api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name));
    const selectedBranch=branchOverride || (githubRepoState?.owner===owner&&githubRepoState?.name===name?githubRepoState.branch:meta.defaultBranch);
    const [listing,branchData]=await Promise.all([api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)+'/files?ref='+encodeURIComponent(selectedBranch)+'&path='+encodeURIComponent(path)),api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)+'/branches')]);
    githubRepoState={fullName:meta.name,owner,name,branch:selectedBranch,defaultBranch:meta.defaultBranch,path,private:meta.private};
    const crumbs=path ? path.split('/') : [];
    const crumbButtons=crumbs.map((part,i)=>{const target=encodeURIComponent(crumbs.slice(0,i+1).join('/'));return `<button class="ghost" onclick="openGithubRepo(decodeURIComponent('${target}'))">${esc(part)}</button>`;}).join('');
    $('githubBrowser').innerHTML=`<section><div class="github-project-head"><div><h3>${esc(meta.name)}</h3><p>${esc(meta.description)}<br>Branche : <select id="githubBranchSelect" onchange="switchGithubBranch(this.value)">${branchData.branches.map(b=>'<option value="'+esc(b.name)+'" '+(b.name===selectedBranch?'selected':'')+'>'+esc(b.name)+'</option>').join('')}</select> · ${meta.private?'Dépôt privé':'Dépôt public'} · ⭐ ${meta.stars}</p></div><a href="${esc(meta.htmlUrl)}" target="_blank" rel="noopener">GitHub ↗</a></div><div class="github-toolbar"><button class="ghost" onclick="openGithubRepo('')">Racine</button>${crumbButtons}<button onclick="createGithubFile()">+ Nouveau fichier</button><button class="ghost" onclick="createGithubBranch()">Nouvelle branche</button><button class="ghost" onclick="openGithubHistory()">Commits</button><button class="ghost" onclick="openGithubPullRequests()">Pull requests</button></div><div class="github-workspace"><aside class="github-tree">${listing.items.map(item=>{const safe=encodeURIComponent(item.path).replace(/'/g,'%27');return '<button class="github-tree-item" onclick="'+(item.type==='dir'?"openGithubRepo(decodeURIComponent('"+safe+"'))":"readGithubFile(decodeURIComponent('"+safe+"'))")+'">'+(item.type==='dir'?'📁 ':'📄 ')+esc(item.name)+'</button>';}).join('')||'<p>Dossier vide.</p>'}</aside><div class="github-editor" id="githubFilePreview"><p>Sélectionne un fichier ou crée-en un.</p></div></div></section>`;
  } catch(error) { say(error.message); }
}
async function readGithubFile(path) {
  if(!githubRepoState) return;
  try {
    const {owner,name,branch}=githubRepoState;
    const file=await api('/github/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)+'/read?ref='+encodeURIComponent(branch)+'&path='+encodeURIComponent(path));
    githubOpenFile={path:file.path,sha:file.sha||'',content:file.content};
    const target=$('githubFilePreview'); if(!target)return;
    const ext=(path.split('.').pop()||'txt').toLowerCase();
    target.innerHTML='<div class="github-editor-head"><strong>'+esc(file.path)+'</strong><span>'+esc(ext.toUpperCase())+'</span></div><div id="githubEditorMount" class="github-monaco-mount"><textarea id="githubEditorCode" class="github-code-editor" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea></div><div class="github-editor-actions"><button onclick="saveGithubFile()">Enregistrer un commit</button><button class="ghost" onclick="renameGithubFile()">Renommer</button><button class="ghost" onclick="deleteGithubFile()">Supprimer</button></div><p class="hint">Le code est stocké dans GitHub. Lunaria ne l’exécute pas automatiquement : l’hébergement du code importé nécessite un environnement d’exécution isolé.</p>';
    $('githubEditorCode').value=file.content; mountGithubEditor(file.content,path);
  } catch(error) { say(error.message); }
}
function mountGithubEditor(value,filePath) {
  if(githubMonacoEditor){githubMonacoEditor.dispose();githubMonacoEditor=null;}
  const fallback=$('githubEditorCode'); if(fallback) fallback.value=value;
  if(typeof require!=='function'||!$('githubEditorMount'))return;
  const ext=(String(filePath).split('.').pop()||'').toLowerCase();
  const languageByExtension={js:'javascript',mjs:'javascript',cjs:'javascript',jsx:'javascript',ts:'typescript',tsx:'typescript',py:'python',java:'java',c:'c',h:'cpp',cpp:'cpp',cc:'cpp',cs:'csharp',go:'go',rs:'rust',php:'php',rb:'ruby',html:'html',htm:'html',css:'css',scss:'scss',less:'less',json:'json',jsonc:'json',yaml:'yaml',yml:'yaml',md:'markdown',markdown:'markdown',sql:'sql',sh:'shell',bash:'shell',zsh:'shell',ps1:'powershell',xml:'xml',svg:'xml',kt:'kotlin',kts:'kotlin',swift:'swift',dart:'dart',lua:'lua',pl:'perl',r:'r',dockerfile:'dockerfile',ini:'ini',toml:'ini',vue:'html',svelte:'html'};
  const language=languageByExtension[ext]||(monaco.languages.getLanguages().find(item=>item.extensions?.includes('.'+ext))?.id)||'plaintext';
  try { require.config({paths:{vs:'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.52.2/min/vs'}}); require(['vs/editor/editor.main'],()=>{
    const mount=$('githubEditorMount'); if(!mount)return;
    const old=$('githubEditorCode'); if(old)old.remove();
    githubMonacoEditor=monaco.editor.create(mount,{value,language,theme:'vs-dark',automaticLayout:true,minimap:{enabled:false},fontSize:13,lineHeight:21,tabSize:2,wordWrap:'off',scrollBeyondLastLine:false,roundedSelection:false,renderWhitespace:'selection'});
  },()=>{say('Éditeur avancé indisponible : mode texte activé.');}); } catch { /* Le textarea reste disponible si le CDN est inaccessible. */ }
}

async function createGithubFile() {
  if(!githubRepoState)return;
  const name=prompt('Nom et chemin du fichier (ex. src/index.js) :'); if(!name)return;
  const clean=name.trim().replace(/^\/+|\/+$/g,'');
  if(!clean||clean.split('/').some(part=>!part||part==='..'))return say('Chemin invalide.');
  githubOpenFile={path:(githubRepoState.path?githubRepoState.path+'/':'')+clean,sha:'',content:''};
  const target=$('githubFilePreview');
  if(target) { target.innerHTML='<div class="github-editor-head"><strong>'+esc(githubOpenFile.path)+'</strong><span>NOUVEAU FICHIER</span></div><div id="githubEditorMount" class="github-monaco-mount"><textarea id="githubEditorCode" class="github-code-editor" spellcheck="false"></textarea></div><div class="github-editor-actions"><button onclick="saveGithubFile()">Créer et committer</button></div>'; mountGithubEditor('',githubOpenFile.path); }
}
async function saveGithubFile() {
  if(!githubRepoState||!githubOpenFile)return;
  const content=githubMonacoEditor?githubMonacoEditor.getValue():($('githubEditorCode')?.value??'');
  try {
    const result=await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/file',{path:githubOpenFile.path,content,sha:githubOpenFile.sha,branch:githubRepoState.branch,message:'Mise à jour depuis Lunaria : '+githubOpenFile.path});
    githubOpenFile.sha=result.sha; githubOpenFile.content=content; say('Commit enregistré sur GitHub.'); await openGithubRepo(githubRepoState.path);
    await readGithubFile(githubOpenFile.path);
  } catch(error) { say(error.message); }
}
async function renameGithubFile() {
  if(!githubRepoState||!githubOpenFile?.sha)return;
  const next=prompt('Nouveau chemin du fichier :',githubOpenFile.path); if(!next||next===githubOpenFile.path)return;
  const clean=next.trim().replace(/^\/+|\/+$/g,''); if(!clean||clean.split('/').some(part=>!part||part==='..'))return say('Chemin invalide.');
  try {
    const content=githubMonacoEditor?githubMonacoEditor.getValue():($('githubEditorCode')?.value??githubOpenFile.content);
    const created=await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/file',{path:clean,content,branch:githubRepoState.branch,message:'Renommage depuis Lunaria : '+clean});
    await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/file',{path:githubOpenFile.path,sha:githubOpenFile.sha,branch:githubRepoState.branch},'DELETE');
    githubOpenFile={path:clean,sha:created.sha,content}; say('Fichier renommé. Deux commits ont été créés.'); await openGithubRepo(''); await readGithubFile(clean);
  } catch(error) { say(error.message); }
}
async function deleteGithubFile() {
  if(!githubRepoState||!githubOpenFile?.sha||!confirm('Supprimer définitivement ce fichier du dépôt ? GitHub conservera son historique dans les commits.'))return;
  try { await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/file',{path:githubOpenFile.path,sha:githubOpenFile.sha,branch:githubRepoState.branch},'DELETE'); githubOpenFile=null; say('Fichier supprimé du dernier commit.'); await openGithubRepo(''); }
  catch(error) { say(error.message); }
}


async function switchGithubBranch(branchName) { if(githubRepoState) await openGithubRepo('',branchName); }
async function createGithubBranch() {
  if(!githubRepoState)return;
  const name=prompt('Nom de la nouvelle branche :'); if(!name)return;
  try { await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/branches',{name,base:githubRepoState.defaultBranch}); say('Branche créée : '+name); await openGithubRepo('',name); }
  catch(error) { say(error.message); }
}
async function openGithubHistory() {
  if(!githubRepoState)return;
  disposeGithubEditor();
  try {
    const data=await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/commits?branch='+encodeURIComponent(githubRepoState.branch));
    const target=$('githubFilePreview'); if(!target)return;
    target.innerHTML='<h3>Historique · '+esc(githubRepoState.branch)+'</h3>'+data.commits.map(c=>'<article class="github-history-item"><strong>'+esc(c.message.split('\n')[0])+'</strong><p>'+esc(c.author)+' · '+esc(c.date?new Date(c.date).toLocaleString():'')+'</p><code>'+esc(c.sha.slice(0,10))+'</code> <a href="'+esc(c.url)+'" target="_blank" rel="noopener">Voir le commit ↗</a></article>').join('')||'<p>Aucun commit.</p>';
  } catch(error) { say(error.message); }
}
async function openGithubPullRequests() {
  if(!githubRepoState)return;
  disposeGithubEditor();
  try {
    const data=await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/pulls');
    const target=$('githubFilePreview'); if(!target)return;
    target.innerHTML='<div class="github-project-head"><h3>Pull requests ouvertes</h3><button onclick="createGithubPullRequest()">+ Nouvelle pull request</button></div>'+data.pulls.map(p=>'<article class="github-history-item"><strong>#'+p.number+' · '+esc(p.title)+'</strong><p>'+esc(p.head)+' → '+esc(p.base)+'</p><a href="'+esc(p.url)+'" target="_blank" rel="noopener">Ouvrir ↗</a></article>').join('')||'<p>Aucune pull request ouverte.</p>';
  } catch(error) { say(error.message); }
}
async function createGithubPullRequest() {
  if(!githubRepoState)return;
  if(githubRepoState.branch===githubRepoState.defaultBranch)return say('Crée ou sélectionne une branche différente de la branche principale avant de proposer une pull request.');
  const title=prompt('Titre de la pull request :'); if(!title)return;
  const body=prompt('Description (facultatif) :')||'';
  try {
    const result=await api('/github/'+encodeURIComponent(githubRepoState.owner)+'/'+encodeURIComponent(githubRepoState.name)+'/pulls',{title,body,head:githubRepoState.branch,base:githubRepoState.defaultBranch});
    say('Pull request #'+result.number+' créée : '+result.url); await openGithubPullRequests();
  } catch(error) { say(error.message); }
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
      <div class="settings-action"><div><strong>Notifications</strong><small>Alertes et activité de ton compte.</small></div><button class="ghost notification-button" type="button" onclick="showNotifications()">Ouvrir <span id="notificationCount" hidden></span></button></div>
      <div class="settings-action"><div><strong>Installer Lunaria</strong><small>Ajouter Lunaria à ton écran d’accueil.</small></div><button class="ghost" type="button" onclick="installLunaria()">Installer</button></div>
      <div class="settings-action"><div><strong>Mises à jour</strong><small>Charger la dernière version du site et de l’application.</small></div><button class="ghost" type="button" onclick="updateLunaria()">Vérifier</button></div>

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
    $('view').innerHTML='<section class="settings-hero"><span class="badge">OWNER</span><h2>Centre de contrôle</h2><p>Personnalise Lunaria, surveille les protections et gère les sauvegardes sans manipuler de fichiers.</p></section>'+`<div class="owner-control-tabs"><button onclick="ownerPublications()">Publications</button><button onclick="ownerSystemControls()">Mode application</button><button onclick="ownerBotControls()">Bots & tokens</button></div>` +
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
      '<p>Sauvegarde complète de toutes les tables : comptes, profils, sessions, tokens de bots, scripts privés et publics, associations, publications, notes, paramètres, notifications et messages. Les copies locales et distantes sont chiffrées ; les mots de passe restent hachés.</p>' +
      '<label>Fréquence<select id="ownerBackupInterval"><option value="1" '+(data.intervalHours===1?'selected':'')+'>Toutes les heures</option><option value="6" '+((data.intervalHours||6)===6?'selected':'')+'>Toutes les 6 heures</option><option value="12" '+(data.intervalHours===12?'selected':'')+'>Toutes les 12 heures</option><option value="24" '+(data.intervalHours===24?'selected':'')+'>Toutes les 24 heures</option></select></label>' +
      '<div class="backup-status"><strong>'+data.backups.length+' sauvegarde(s) disponible(s)</strong><small>'+(data.backups[0]?'Dernière sauvegarde : '+new Date(data.backups[0].createdAt).toLocaleString():'Aucune sauvegarde')+'</small><small>'+(data.backups[0]?.remote?'Copie distante chiffrée Supabase confirmée.':data.storage==='supabase'?'Stockage distant prêt ; vérifie la dernière sauvegarde.':'Copie distante non confirmée : vérifie la configuration Supabase.')+'</small><small>Une sauvegarde automatique complète est créée selon la fréquence choisie.</small></div>' +
      '<div class="owner-actions"><button class="auth-primary" onclick="saveOwnerBackupSettings()">Enregistrer la fréquence</button><button onclick="createOwnerBackup()">Créer une sauvegarde maintenant</button><button class="ghost" onclick="restoreLatestOwnerBackup()">Restaurer la plus récente</button></div></section>' +
      '<section class="settings-footer"><button class="ghost" onclick="show(\'Paramètres\')">Retour aux paramètres</button></section>';
  } catch(e) { say(e.message||'Impossible de charger le centre Owner.'); }
}
async function ownerPublications(){
 if(me?.role!=='owner')return say('Réservé à l’Owner.');
 try{const rows=await api('/owner/publications');$('view').innerHTML='<section><button class="ghost" onclick="ownerConsole()">← Centre Owner</button><h2>Publications publiques</h2><p>Valide ou retire les scripts proposés à la communauté.</p></section>'+rows.map(s=>'<section><div class="bot-slot-head"><strong>'+esc(s.title)+'</strong><span class="badge">'+(s.approved?'Publié':'En attente')+'</span></div><p>'+esc(s.description)+' · '+esc(s.author)+'</p><button onclick="ownerSetPublication('+s.id+',true)">Approuver</button><button class="ghost" onclick="ownerSetPublication('+s.id+',false)">Retirer / refuser</button></section>').join('')||'<section>Aucune publication.</section>';}catch(e){say(e.message);}
}
async function ownerSetPublication(id,approved){try{await api('/owner/publications/'+id,{approved},'PUT');await ownerPublications();say(approved?'Publication approuvée.':'Publication retirée.');}catch(e){say(e.message);}}
async function ownerSystemControls(){
 if(me?.role!=='owner')return say('Réservé à l’Owner.');
 try{const d=await api('/owner/system-controls');$('view').innerHTML='<section><button class="ghost" onclick="ownerConsole()">← Centre Owner</button><h2>Mode de l’application</h2><p>Active le mode maintenance global. Les comptes classiques sont temporairement bloqués ; le compte Owner conserve l’accès pour rétablir le service.</p><label class="owner-toggle"><input id="ownerLockApp" type="checkbox" '+(d.lockApp?'checked':'')+'> Activer le mode maintenance (seul l’Owner peut accéder à Lunaria)</label><button class="auth-primary" onclick="saveOwnerSystemControls()">Enregistrer le mode</button></section>';}catch(e){say(e.message);}
}
async function ownerBotControls(){
 if(me?.role!=='owner')return say('Réservé à l’Owner.');
 try{const d=await api('/owner/system-controls');$('view').innerHTML='<section><button class="ghost" onclick="ownerConsole()">← Centre Owner</button><h2>Gestion des bots et tokens</h2><p>Contrôle les connexions sans supprimer les tokens déjà enregistrés.</p><label class="owner-toggle"><input id="ownerLockTokens" type="checkbox" '+(d.lockTokens?'checked':'')+'> Bloquer l’ajout ou le remplacement de tokens</label><label class="owner-toggle"><input id="ownerLockBots" type="checkbox" '+(d.lockBots?'checked':'')+'> Désactiver les bots connectés et bloquer leur démarrage</label><button class="auth-primary" onclick="saveOwnerBotControls()">Enregistrer les contrôles</button><p class="settings-note">Le verrouillage des bots les déconnecte sans effacer leurs configurations.</p></section>';}catch(e){say(e.message);}
}
async function saveOwnerSystemControls(){try{const current=await api('/owner/system-controls');await api('/owner/system-controls',{lockApp:$('ownerLockApp').checked,lockTokens:current.lockTokens,lockBots:current.lockBots},'PUT');say('Mode de publication enregistré.');await ownerSystemControls();}catch(e){say(e.message);}}
async function saveOwnerBotControls(){try{const current=await api('/owner/system-controls');await api('/owner/system-controls',{lockApp:current.lockApp,lockTokens:$('ownerLockTokens').checked,lockBots:$('ownerLockBots').checked},'PUT');say('Contrôles des bots enregistrés.');await ownerBotControls();}catch(e){say(e.message);}}
async function previewOwnerImage(inputId,previewId) { try { const data=await readProfileImage(inputId,previewId==='ownerBackgroundPreview'?1600:512,previewId==='ownerBackgroundPreview'?1000:512); if(data){$(previewId).src=data;$(previewId).hidden=false;} } catch(e){say(e.message);} }
async function saveOwnerAppearance() {
  try { const current=await api('/owner/console'); const icon=await readProfileImage('ownerIconFile',512,512); const background=await readProfileImage('ownerBackgroundFile',1600,1000);
    await api('/owner/console',{branding:{name:$('ownerAppName').value.trim(),icon:icon||current.branding.icon,background:background||current.branding.background},protection:current.protection,intervalHours:current.intervalHours},'PUT');
    appBrandingCache={name:$('ownerAppName').value.trim()||'Lunaria',background:background||current.branding.background,icon:'/branding/icon'}; document.title=appBrandingCache.name; const brandTitle=document.querySelector('.brand h1'); if(brandTitle)brandTitle.textContent=appBrandingCache.name; const logo=document.querySelector('.brand-mark img'); if(logo)logo.src='/branding/icon?v='+Date.now(); if(background)$('wallpaper').style.backgroundImage='url("'+background+'")'; // L’icône personnalisée reste visible dans Lunaria, sans modifier l’icône installée sur l’écran d’accueil.
    say('Apparence enregistrée.');
  } catch(e){say(e.message||'Impossible de sauvegarder l’apparence.');}
}
async function saveOwnerProtection() { try { const current=await api('/owner/console'); await api('/owner/console',{branding:current.branding,protection:{antiRaid:$('ownerAntiRaid').checked,antiBot:$('ownerAntiBot').checked,joinLimit:Number($('ownerRaidLimit').value),windowSeconds:Number($('ownerRaidWindow').value)},intervalHours:current.intervalHours},'PUT');say('Réglages de protection enregistrés.'); } catch(e){say(e.message||'Erreur de protection.');} }
async function saveOwnerBackupSettings() { try { const current=await api('/owner/console'); await api('/owner/console',{branding:current.branding,protection:current.protection,intervalHours:Number($('ownerBackupInterval').value)},'PUT');say('Fréquence de sauvegarde enregistrée.'); } catch(e){say(e.message||'Erreur de sauvegarde.');} }
async function createOwnerBackup() { try { const r=await api('/owner/backups',{});say(r.ok?(r.remote?'Sauvegarde chiffrée enregistrée sur Supabase : '+r.name:'Sauvegarde locale créée, mais copie Supabase indisponible : '+(r.remoteError||'vérifie la clé Render.')):r.message||'Sauvegarde impossible');await ownerConsole(); } catch(e){say(e.message||'Sauvegarde impossible.');} }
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
    me={...me,...await api('/profile',body,'PUT')};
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

async function creatorDirectory() {
 const creators=await api('/creators');
 $('view').innerHTML='<section><h2>Créateurs Lunaria</h2><p>Découvre les personnes qui partagent leurs scripts et consulte leurs profils publics.</p></section>'+(creators.map(c=>'<section class="creator-card"><div class="creator-heading">'+(c.avatar?'<img class="creator-avatar" src="'+esc(c.avatar)+'" alt="">':'<div class="creator-avatar creator-placeholder">✦</div>')+'<div><h3>'+esc(c.name)+'</h3><small>@'+esc(c.handle||c.name)+'</small></div></div><p>'+esc(c.bio||'Créateur de scripts Lunaria')+'</p><div class="creator-meta">★ '+Number(c.profileRating||0).toFixed(1)+' / 5 · '+c.profileRatingCount+' avis · '+c.scriptCount+' script(s)</div><button onclick="creatorProfile('+c.id+')">Voir le profil</button></section>').join('')||'<section>Aucun créateur public pour le moment.</section>');
}
async function creatorProfile(id) {
 const data=await api('/creators/'+id),c=data.creator;
 const profileStars=Array.from({length:5},(_,i)=>'<button class="star-button" onclick="rateCreator('+id+','+(i+1)+')">'+(i<Number(c.myProfileRating||0)?'★':'☆')+'</button>').join('');
 $('view').innerHTML='<section><button class="ghost" onclick="show(\'Créateurs\')">← Tous les créateurs</button>'+(c.banner?'<img class="creator-banner" src="'+esc(c.banner)+'">':'')+'<div class="creator-heading">'+(c.avatar?'<img class="creator-avatar creator-avatar-large" src="'+esc(c.avatar)+'">':'<div class="creator-avatar creator-avatar-large creator-placeholder">✦</div>')+'<div><h2>'+esc(c.name)+'</h2><small>@'+esc(c.handle||c.name)+'</small></div></div><p>'+esc(c.bio||'Aucune bio renseignée.')+'</p><div class="creator-meta">★ '+Number(c.profileRating||0).toFixed(1)+' / 5 · '+c.profileRatingCount+' avis</div><h3>Noter ce profil</h3><div class="star-rating">'+(c.id===me.id?'Ton propre profil':profileStars)+'</div><small>Une note par compte, modifiable à tout moment. Aucun ajout en ami.</small></section><section><h3>Ses scripts publics</h3>'+
 data.scripts.map(s=>'<article class="creator-script"><h4>'+esc(s.content.icon||'✨')+' '+esc(s.title)+'</h4><p>'+esc(s.description)+'</p><div class="creator-meta">★ '+Number(s.rating||0).toFixed(1)+' / 5 · '+s.ratingCount+' avis</div><div class="star-rating">'+(c.id===me.id?'':Array.from({length:5},(_,i)=>'<button class="star-button" onclick="rateScript('+s.id+','+(i+1)+','+id+')">'+(i<Number(s.myRating||0)?'★':'☆')+'</button>').join(''))+'</div><details><summary>Voir les commandes</summary>'+(s.content.commands||[]).map(cmd=>'<p><strong>/'+esc(cmd.name)+'</strong> — '+esc(cmd.description||'')+'</p>').join('')+'</details></article>').join('')+'</section>';
}
async function rateCreator(id,rating) { await api('/creators/'+id+'/rating',{rating}); say('Note du profil enregistrée.'); await creatorProfile(id); }
async function rateScript(id,rating,creatorId) { await api('/scripts/'+id+'/rating',{rating}); say('Note du script enregistrée.'); await creatorProfile(creatorId); }
async function shop(type) {
  const list=(await api('/scripts')).filter(s=>s.type===type), staff=me.role!=='member';
  const example=type==='protect'?{category:'Sécurité',icon:'🛡️',antiLink:true,antiSpam:true,badWords:[],commands:[]}:{category:'Communauté',icon:'✨',commands:[{name:'salut',description:'Répond au message de bienvenue',question:'Comment souhaites-tu être accueilli ?',reply:'Coucou ! Bienvenue dans la communauté.'}],antiLink:false,antiSpam:false,badWords:[]};
  $('view').innerHTML=`<section><h2>${type==='protect'?'Protection':'Bibliothèque de scripts'}</h2><p>Crée tes propres packs, modifie-les et garde-les privés ou propose-les à la communauté. Jusqu’à 100 commandes par script · 15 000 caractères pour la communauté · 10 000 en privé.</p>
    <button class="${type==='bot'?'':'ghost'}" onclick="show('Scripts')">Communauté</button><button class="${type==='protect'?'':'ghost'}" onclick="show('Protection')">Protection</button></section>`+
  (list.map(s=>`<section><div class="bot-slot-head"><span class="badge">${esc(s.content.category||s.type)}${s.title==='Lunaria Protect' && !(s.content.commands||[]).length?' · Protections configurables': ' · '+(s.content.commands?.length||0)+'/100'}</span><span>${s.visibility==='private'?'Privé':s.approved?'Communauté':'En attente'}</span></div><h3>${esc(s.content.icon||'✨')} ${esc(s.title)}</h3><p>${esc(s.description)}<br>Par <button class="text-link" onclick="creatorProfile(${s.authorId})">${esc(s.author)}</button></p><div class="creator-meta">★ ${Number(s.rating||0).toFixed(1)} / 5 · ${s.ratingCount} avis</div>${s.authorId!==me.id&&s.visibility==='community'&&s.approved?'<div class="star-rating">'+Array.from({length:5},(_,i)=>'<button class="star-button" onclick="rateScript('+s.id+','+(i+1)+','+s.authorId+')">'+(i<Number(s.myRating||0)?'★':'☆')+'</button>').join('')+'</div>':''}
    <details><summary>Afficher les commandes et descriptions</summary>${(s.content.commands||[]).map(c=>`<details class="command-detail"><summary>/${esc(c.name)} — ${esc(c.description||'Sans description')}</summary><p>${esc(c.question||'')}</p><p><strong>Réponse :</strong> ${esc(c.reply)}</p></details>`).join('')||'<p>Aucune commande dans ce pack.</p>'}<details><summary>Options de protection</summary><pre>${esc(JSON.stringify({antiLink:s.content.antiLink,antiSpam:s.content.antiSpam,badWords:s.content.badWords},null,2))}</pre></details></details>
    ${s.author===me.name?'<button onclick="editScript('+s.id+')">Modifier</button><button class="ghost" onclick="deleteScript('+s.id+')">Supprimer</button>':''}
    ${s.approved?'<button onclick="show(\'Bots\')">Associer à un bot</button>':''}
    ${staff&&!s.approved?'<button class="ok" onclick="review('+s.id+',true)">Approuver</button><button class="ghost" onclick="review('+s.id+',false)">Refuser</button>':''}
  </section>`).join('')||'<section>Aucun script pour le moment.</section>')+
  `<section><h2 id="scriptFormTitle">Créer un script</h2><p>Éditeur structuré : les commandes restent des réponses textuelles, le code importé n’est jamais exécuté.</p>
    ${field('title','Titre','')}${field('desc','Description','')}${field('category','Catégorie',type==='protect'?'Sécurité':'Communauté')}${field('scriptIcon','Icône (emoji)','✨')}
    <label>Script JavaScript Lunaria (.js)<textarea id="code" rows="12" spellcheck="false" placeholder='module.exports = {"commands":[{"name":"salut","reply":"Bienvenue !"}]};' oninput="updateScriptCharacterCount()"></textarea></label>
    <p>JavaScript Lunaria : syntaxe vérifiée, commandes déclaratives. 100 commandes maximum.</p>
    <label>Publication<select id="visibility" onchange="updateScriptCharacterCount()"><option value="private">Pour soi-même · privé</option><option value="community">Pour la communauté</option></select></label>
    <p id="scriptCharacterCount" class="script-character-count" aria-live="polite">0 / 10 000 caractères</p>
    <button id="scriptSaveButton" onclick="publish('${type}')">Créer le script</button><button class="ghost" onclick="resetScriptEditor('${type}')">Nouveau</button>
  </section>`;
  updateScriptCharacterCount();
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
  if($('visibility')) $('visibility').value='private';
  updateScriptCharacterCount();
  $('scriptFormTitle').textContent='Créer un script'; $('scriptSaveButton').textContent='Créer le script';
}
async function editScript(id) {
  const s=(await api('/scripts')).find(x=>x.id===id);
  if(!s) return say('Script introuvable');
  editingScriptId=id;
  $('title').value=s.title; $('desc').value=s.description; $('category').value=s.content.category||'Communauté'; $('scriptIcon').value=s.content.icon||'✨';
  $('code').value='module.exports = '+JSON.stringify(s.content,null,2)+';'; $('visibility').value=s.visibility;
  updateScriptCharacterCount();
  $('scriptFormTitle').textContent='Modifier : '+s.title; $('scriptSaveButton').textContent='Enregistrer les modifications';
  $('scriptFormTitle').scrollIntoView({behavior:'smooth'});
}
async function deleteScript(id) {
  if(!confirm('Supprimer définitivement ce script ?')) return;
  await api('/scripts/'+id,null,'DELETE'); say('Script supprimé'); await show(page);
}
function parseScriptEditor(source) {
  const text=String(source||'').trim().replace(/^module\.exports\s*=\s*/,'').replace(/;\s*$/,'');
  return JSON.parse(text);
}
function updateScriptCharacterCount() {
  const code=$('code'), visibility=$('visibility'), counter=$('scriptCharacterCount');
  if(!code||!counter) return;
  const limit=visibility?.value==='community'?15000:10000;
  const count=Array.from(code.value).length;
  counter.textContent=count.toLocaleString('fr-FR')+' / '+limit.toLocaleString('fr-FR')+' caractères';
  counter.classList.toggle('over-limit',count>limit);
}
async function publish(type) {
  let content;
  const source=$('code').value, visibility=$('visibility').value, limit=visibility==='community'?15000:10000;
  if(Array.from(source).length>limit) return say('Script trop long : '+limit.toLocaleString('fr-FR')+' caractères maximum pour cette publication.');
  try { content=parseScriptEditor(source); } catch { return say('Erreur JavaScript : utilise module.exports = {"commands":[{"name":"salut","reply":"Bienvenue !"}]};'); }
  content.category=$('category').value.trim(); content.icon=$('scriptIcon').value.trim();
  if(!Array.isArray(content.commands)||content.commands.length>100) return say('Ajoute une liste de 100 commandes maximum');
  const payload={type,content,title:$('title').value.trim(),description:$('desc').value.trim(),visibility};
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