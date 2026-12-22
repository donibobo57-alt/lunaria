'use strict';
const crypto = require('crypto');
const vm = require('vm');
const { Client, GatewayIntentBits: I } = require('discord.js');
const { Readable } = require('node:stream');
const net = require('node:net');
const dns = require('node:dns').promises;
const {
  VoiceConnectionStatus, NoSubscriberBehavior,
  createAudioPlayer, createAudioResource, joinVoiceChannel, entersState
} = require('@discordjs/voice');
const ffmpegPath = require('ffmpeg-static');
if (ffmpegPath && !process.env.FFMPEG_PATH) process.env.FFMPEG_PATH = ffmpegPath;
const { db } = require('./db');

if (!process.env.SECRET) throw new Error('Définis SECRET sur le serveur');
const key = crypto.scryptSync(process.env.SECRET, 'lunaria', 32);
const bots = new Map();
const connectedAt = new Map();
const joinWindows = new Map();
const raidAlertAt = new Map();
const voiceSessions = new Map();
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
  const commands = list(s.commands);
  if (commands.length > 100) throw new Error('Un script peut contenir 100 commandes maximum');
  return {
    category: String(s.category || 'Communauté').trim().slice(0, 40),
    icon: String(s.icon || '✨').trim().slice(0, 8),
    commands: commands.map(c => ({
      name: String(c?.name || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30),
      description: String(c?.description || '').trim().slice(0, 240),
      question: String(c?.question || '').trim().slice(0, 500),
      reply: String(c?.reply || '').slice(0, 1500)
    })).filter(c => c.name && c.reply),
    antiLink: !!s.antiLink, antiSpam: !!s.antiSpam,
    welcomeChannelId: /^\d{17,20}$/.test(String(s.welcomeChannelId||'')) ? String(s.welcomeChannelId) : '',
    welcomeMessage: String(s.welcomeMessage||'').slice(0,1000),
    farewellChannelId: /^\d{17,20}$/.test(String(s.farewellChannelId||'')) ? String(s.farewellChannelId) : '',
    farewellMessage: String(s.farewellMessage||'').slice(0,1000),
    badWords: list(s.badWords).slice(0, 100).map(w => String(w).toLowerCase().slice(0, 60)).filter(Boolean)
  };
}
function scriptCharacterLimit(user, visibility='private') { return visibility === 'community' ? 15000 : 10000; }
function parseLunariaJavaScript(source,user) {
  if(typeof source!=='string' || !source.trim()) throw new Error('Le code JavaScript est vide.');
  const size=Array.from(source).length, limit=scriptCharacterLimit(user);
  if(size>limit) throw new Error('Script trop volumineux : '+size+' caractères. Limite : '+limit+'.');
  try { new vm.Script(source,{filename:'lunaria-user-script.js'}); }
  catch(error) { throw new Error('Erreur JavaScript : '+String(error.message).slice(0,180)); }
  const body=source.replace(/^\s*(?:module\.)?exports\s*=\s*/,'').trim().replace(/;\s*$/,'');
  let config;
  try { config=JSON.parse(body); }
  catch { throw new Error('Format non reconnu. Utilise un fichier JSON ou un fichier .js déclaratif : module.exports = {"commands":[{"name":"ping","prefix":"slash","reply":"Pong !"}]};. Le JavaScript arbitraire n’est pas exécuté sur les bots partagés.'); }
  if(!config || Array.isArray(config) || Object.keys(config).some(k=>k!=='commands') || !Array.isArray(config.commands) || config.commands.length>100) throw new Error('Le script doit contenir uniquement un tableau commands (100 commandes maximum).');
  const seen=new Set();
  const commands=config.commands.map((item,index)=>{
    const rawName=String(item?.name||'').trim().toLowerCase();
    const inferredSlash=rawName.startsWith('/');
    const name=rawName.replace(/^\/+/, '');
    const reply=String(item?.reply||'');
    if(!/^[a-z0-9_-]{1,30}$/.test(name)) throw new Error('Commande '+(index+1)+' : nom invalide. Discord accepte uniquement les lettres minuscules, chiffres, tirets et tirets bas dans un nom slash (pas de @).');
    if(seen.has(name)) throw new Error('Commande en double : /'+name);
    if(!reply.trim() || reply.length>1500) throw new Error('Commande /'+name+' : réponse obligatoire, 1 500 caractères maximum.');
    const prefix=String(item?.prefix||(inferredSlash?'slash':'!')); if(!['!','?','none','slash'].includes(prefix)) throw new Error('Commande /'+name+' : préfixe invalide (!, ?, none ou slash).');
    seen.add(name); return {name,reply,prefix,description:String(item?.description||('Commande '+name)).slice(0,240)};
  });
  return {commands,size,limit};
}
function validateScriptSize(config, user, visibility='private') {
  const size=Array.from(JSON.stringify(config)).length;
  const limit=scriptCharacterLimit(user,visibility);
  if(size>limit) throw new Error('Script trop volumineux : '+size+' caractères. Limite : '+limit+' caractères.');
  return config;
}
function stop(userId, slot) {
  const key = botKey(userId, slot);
  const voicePrefix=key+':';
  for (const [voiceKey, session] of voiceSessions) {
    if (voiceKey.startsWith(voicePrefix)) {
      try { session.player.stop(true); session.connection.destroy(); } catch {}
      voiceSessions.delete(voiceKey);
    }
  }
  bots.get(key)?.destroy();
  bots.delete(key);
  connectedAt.delete(key);
  db.prepare('UPDATE bot_slots SET connected_at=NULL WHERE user_id=? AND slot=?').run(userId,slot);
}
async function start(userId, slot, encrypted) {
  stop(userId, slot);
  if(db.prepare("SELECT value FROM settings WHERE key='bots_locked'").get()?.value==='true') throw new Error('Les bots sont temporairement désactivés par l’Owner.');
  const client = new Client({ intents: [I.Guilds, I.GuildMembers, I.GuildMessages, I.MessageContent], allowedMentions: { parse: [] } });
  const recent = new Map();
  const markConnected = () => {
    const startedAt=Date.now();
    connectedAt.set(botKey(userId,slot),startedAt);
    db.prepare('UPDATE bot_slots SET connected_at=? WHERE user_id=? AND slot=?').run(startedAt,userId,slot);
  };
  async function syncSlashCommands() {
    try {
      const custom=db.prepare('SELECT commands_json FROM bot_custom_scripts WHERE user_id=? AND slot=? AND enabled=1').all(userId,slot).flatMap(row=>{try{return JSON.parse(row.commands_json).filter(c=>c.prefix==='slash');}catch{return [];}});
      const installed=db.prepare(`SELECT s.content FROM scripts s JOIN bot_installs i ON i.script_id=s.id WHERE i.user_id=? AND i.slot=? AND s.approved=1 AND s.type='bot'`).all(userId,slot).flatMap(row=>{try{return clean(JSON.parse(row.content)).commands;}catch{return [];}});
      const voiceCommand={name:'voice',description:'Rejoindre un salon et diffuser un audio',type:1,options:[
        {type:1,name:'join',description:'Rejoindre ton salon vocal'},
        {type:1,name:'leave',description:'Quitter le salon vocal'},
        {type:1,name:'play',description:'Lire une pièce audio jointe ou un lien direct',options:[
          {type:11,name:'audio',description:'Fichier audio à diffuser',required:false},
          {type:3,name:'url',description:'Lien HTTPS direct vers un fichier ou flux audio',required:false}
        ]},
        {type:1,name:'pause',description:'Mettre la lecture en pause'},
        {type:1,name:'resume',description:'Reprendre la lecture'},
        {type:1,name:'stop',description:'Arrêter la lecture'}
      ]};
      const moderationCommand={name:'mod',description:'Actions de modération avec contrôle des permissions',type:1,options:[
        {type:1,name:'ban',description:'Bannir un membre',options:[{type:6,name:'member',description:'Membre à bannir',required:true},{type:3,name:'reason',description:'Raison',required:false},{type:4,name:'delete_days',description:'Jours de messages à supprimer (0 à 7)',required:false,min_value:0,max_value:7}]},
        {type:1,name:'kick',description:'Expulser un membre',options:[{type:6,name:'member',description:'Membre à expulser',required:true},{type:3,name:'reason',description:'Raison',required:false}]},
        {type:1,name:'timeout',description:'Mettre un membre en pause',options:[{type:6,name:'member',description:'Membre concerné',required:true},{type:4,name:'minutes',description:'Durée en minutes (1 à 40320)',required:true,min_value:1,max_value:40320},{type:3,name:'reason',description:'Raison',required:false}]},
        {type:1,name:'untimeout',description:'Retirer une mise en pause',options:[{type:6,name:'member',description:'Membre concerné',required:true},{type:3,name:'reason',description:'Raison',required:false}]},
        {type:1,name:'warn',description:'Envoyer un avertissement privé',options:[{type:6,name:'member',description:'Membre concerné',required:true},{type:3,name:'reason',description:'Raison',required:true}]},
        {type:1,name:'purge',description:'Supprimer des messages récents',options:[{type:4,name:'amount',description:'Nombre de messages (1 à 100)',required:true,min_value:1,max_value:100}]},
        {type:1,name:'lock',description:'Bloquer les nouveaux messages dans ce salon'},
        {type:1,name:'unlock',description:'Réautoriser les messages dans ce salon'},
        {type:1,name:'slowmode',description:'Régler le mode lent',options:[{type:4,name:'seconds',description:'Secondes (0 à 21600)',required:true,min_value:0,max_value:21600}]},
        {type:1,name:'role_add',description:'Ajouter un rôle à un membre',options:[{type:6,name:'member',description:'Membre',required:true},{type:8,name:'role',description:'Rôle',required:true}]},
        {type:1,name:'role_remove',description:'Retirer un rôle à un membre',options:[{type:6,name:'member',description:'Membre',required:true},{type:8,name:'role',description:'Rôle',required:true}]}
      ]};
      const unique=new Map(); unique.set('voice',voiceCommand); unique.set('mod',moderationCommand);
      for(const command of [...custom,...installed]) if(command.name && command.name!=='voice' && command.name!=='mod' && !unique.has(command.name)) unique.set(command.name,command);
      const payload=[...unique.values()].slice(0,100).map(command=>command.options?command:{name:command.name,description:String(command.description||('Commande '+command.name)).slice(0,100).trim()||('Commande '+command.name),type:1});
      await client.application.commands.set(payload);
      console.log('[Lunaria] '+payload.length+' commande(s) slash synchronisée(s), dont /voice, pour '+client.user.tag+' ('+userId+':'+slot+').');
    } catch(error) { console.error('[Lunaria] Synchronisation des commandes slash impossible pour '+userId+':'+slot+':',error.message); }
  }
  client.once('ready', () => { markConnected(); syncSlashCommands(); });
  async function handleVoiceCommand(interaction) {
    const action=interaction.options.getSubcommand();
    const sessionKey=botKey(userId,slot)+':'+interaction.guildId;
    const existing=voiceSessions.get(sessionKey);
    const member=await interaction.guild.members.fetch(interaction.user.id).catch(()=>null);
    const userChannel=member?.voice?.channel;
    if(action==='join' || action==='play') {
      if(!userChannel) return interaction.reply({content:'Rejoins d’abord un salon vocal.',ephemeral:true});
      const botMember=interaction.guild.members.me || await interaction.guild.members.fetch(client.user.id).catch(()=>null);
      const permissions=userChannel.permissionsFor(botMember);
      if(!permissions?.has(['Connect','Speak','ViewChannel'])) return interaction.reply({content:'Le bot doit avoir les permissions Voir le salon, Se connecter et Parler.',ephemeral:true});
      let session=existing;
      if(!session || session.connection.state.status===VoiceConnectionStatus.Destroyed || session.connection.joinConfig.channelId!==userChannel.id) {
        if(session) { try { session.player.stop(true); session.connection.destroy(); } catch {} }
        const connection=joinVoiceChannel({channelId:userChannel.id,guildId:interaction.guildId,adapterCreator:interaction.guild.voiceAdapterCreator,selfDeaf:true});
        await entersState(connection,VoiceConnectionStatus.Ready,15000);
        const player=createAudioPlayer({behaviors:{noSubscriber:NoSubscriberBehavior.Stop}});
        connection.subscribe(player);
        session={connection,player,channelId:userChannel.id};
        voiceSessions.set(sessionKey,session);
        player.on('error',error=>console.error('[Lunaria] Erreur de lecture vocale:',error.message));
        connection.on(VoiceConnectionStatus.Destroyed,()=>{if(voiceSessions.get(sessionKey)===session)voiceSessions.delete(sessionKey);});
      }
      if(action==='join') return interaction.reply({content:'Connecté au salon vocal **'+userChannel.name+'**.'});
      const attachment=interaction.options.getAttachment('audio');
      const rawUrl=interaction.options.getString('url');
      if(Boolean(attachment)===Boolean(rawUrl)) return interaction.reply({content:'Fournis exactement un fichier audio OU un lien HTTPS direct.',ephemeral:true});
      const sourceUrl=attachment?.url||rawUrl;
      let parsed;
      try { parsed=new URL(sourceUrl); } catch { return interaction.reply({content:'Lien audio invalide.',ephemeral:true}); }
      if(parsed.protocol!=='https:' || parsed.username || parsed.password || parsed.port || parsed.hostname==='localhost' || parsed.hostname.endsWith('.local') || net.isIP(parsed.hostname)) {
        return interaction.reply({content:'Seuls les liens HTTPS publics sans identifiant intégré sont acceptés.',ephemeral:true});
      }
      const resolved=await dns.lookup(parsed.hostname,{all:true,verbatim:true});
      const isPrivateAddress=address=>{
        if(net.isIP(address)===4) {
          const o=address.split('.').map(Number);
          return o[0]===0 || o[0]===10 || o[0]===127 || (o[0]===169&&o[1]===254) ||
            (o[0]===172&&o[1]>=16&&o[1]<=31) || (o[0]===192&&o[1]===168) ||
            (o[0]===100&&o[1]>=64&&o[1]<=127) || o[0]>=224;
        }
        const ip=address.toLowerCase();
        if(ip.startsWith('::ffff:')) return isPrivateAddress(ip.slice(7));
        return ip==='::' || ip==='::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb');
      };
      if(!resolved.length || resolved.some(entry=>isPrivateAddress(entry.address))) {
        return interaction.reply({content:'Cette adresse ne peut pas être utilisée comme source audio publique.',ephemeral:true});
      }
      await interaction.deferReply();
      const response=await fetch(parsed.href,{redirect:'error',signal:AbortSignal.timeout(20000),headers:{'User-Agent':'Lunaria-Discord-Audio/1.0'}});
      if(!response.ok) throw new Error('La source audio répond avec le statut HTTP '+response.status+'.');
      const contentType=String(response.headers.get('content-type')||'').toLowerCase();
      const length=Number(response.headers.get('content-length')||0);
      const maxBytes=20*1024*1024;
      if(length>maxBytes) throw new Error('Le fichier dépasse la limite de 20 Mo.');
      if(!(contentType.startsWith('audio/') || contentType==='application/octet-stream' || /\.(mp3|wav|ogg|opus|webm|m4a|aac|flac)(?:$|\?)/i.test(parsed.pathname))) {
        throw new Error('Le lien ne semble pas pointer vers un fichier audio direct.');
      }
      const bytes=Buffer.from(await response.arrayBuffer());
      if(!bytes.length || bytes.length>maxBytes) throw new Error('Fichier audio vide ou supérieur à 20 Mo.');
      const resource=createAudioResource(Readable.from([bytes]));
      session.player.play(resource);
      await interaction.editReply('Lecture lancée dans **'+userChannel.name+'**. Utilise /voice pause, /voice resume ou /voice stop pour la contrôler.');
      return;
    }
    if(!existing) return interaction.reply({content:'Le bot n’est connecté à aucun salon vocal.',ephemeral:true});
    if(!member?.voice?.channelId || member.voice.channelId!==existing.channelId) return interaction.reply({content:'Tu dois être dans le même salon vocal que le bot pour le contrôler.',ephemeral:true});
    if(action==='leave') {
      existing.player.stop(true); existing.connection.destroy(); voiceSessions.delete(sessionKey);
      return interaction.reply({content:'Le bot a quitté le salon vocal.'});
    }
    if(action==='pause') {
      if(!existing.player.pause()) return interaction.reply({content:'Aucune lecture en cours.',ephemeral:true});
      return interaction.reply({content:'Lecture mise en pause.'});
    }
    if(action==='resume') {
      if(!existing.player.unpause()) return interaction.reply({content:'Aucune lecture en pause.',ephemeral:true});
      return interaction.reply({content:'Lecture reprise.'});
    }
    if(action==='stop') {
      existing.player.stop(true);
      return interaction.reply({content:'Lecture arrêtée.'});
    }
  }
  async function handleModerationCommand(interaction) {
    const action=interaction.options.getSubcommand();
    const reason=String(interaction.options.getString('reason')||'Action de modération Lunaria').slice(0,450);
    const caller=await interaction.guild.members.fetch(interaction.user.id);
    const botMember=interaction.guild.members.me || await interaction.guild.members.fetch(client.user.id);
    const requirePermission=(permission)=>{
      if(!interaction.memberPermissions?.has(permission)) throw new Error('Tu n’as pas la permission Discord requise : '+permission+'.');
      if(!botMember.permissions.has(permission)) throw new Error('Le bot n’a pas la permission Discord requise : '+permission+'.');
    };
    const getTarget=async()=>{
      const user=interaction.options.getUser('member',true);
      const target=await interaction.guild.members.fetch(user.id).catch(()=>null);
      if(!target) throw new Error('Ce membre n’est plus présent sur le serveur.');
      if(target.id===interaction.guild.ownerId) throw new Error('Le propriétaire du serveur ne peut pas être modéré.');
      if(caller.id!==interaction.guild.ownerId && target.roles.highest.comparePositionTo(caller.roles.highest)>=0) throw new Error('La hiérarchie des rôles t’empêche d’agir sur ce membre.');
      if(target.roles.highest.comparePositionTo(botMember.roles.highest)>=0) throw new Error('La hiérarchie des rôles empêche le bot d’agir sur ce membre.');
      return target;
    };
    if(action==='ban') {
      requirePermission('BanMembers');
      const target=await getTarget();
      if(!target.bannable) throw new Error('Le bot ne peut pas bannir ce membre.');
      const days=interaction.options.getInteger('delete_days')??0;
      await target.ban({reason,deleteMessageSeconds:days*86400});
      return interaction.reply({content:'Membre banni. Raison : '+reason,allowedMentions:{parse:[]}});
    }
    if(action==='kick') {
      requirePermission('KickMembers');
      const target=await getTarget();
      if(!target.kickable) throw new Error('Le bot ne peut pas expulser ce membre.');
      await target.kick(reason);
      return interaction.reply({content:'Membre expulsé. Raison : '+reason,allowedMentions:{parse:[]}});
    }
    if(action==='timeout' || action==='untimeout') {
      requirePermission('ModerateMembers');
      const target=await getTarget();
      if(!target.moderatable) throw new Error('Le bot ne peut pas modifier la mise en pause de ce membre.');
      const minutes=interaction.options.getInteger('minutes');
      await target.timeout(action==='timeout'?minutes*60*1000:null,reason);
      return interaction.reply({content:action==='timeout'?'Membre mis en pause pendant '+minutes+' minute(s).':'Mise en pause retirée.',allowedMentions:{parse:[]}});
    }
    if(action==='warn') {
      requirePermission('ModerateMembers');
      const target=await getTarget();
      const warning=String(interaction.options.getString('reason',true)).slice(0,800);
      await target.send({content:'Avertissement sur **'+interaction.guild.name+'** : '+warning,allowedMentions:{parse:[]}});
      return interaction.reply({content:'Avertissement envoyé en message privé.',ephemeral:true});
    }
    if(action==='purge') {
      requirePermission('ManageMessages');
      if(!interaction.channel?.bulkDelete) throw new Error('Cette commande doit être utilisée dans un salon textuel compatible.');
      const amount=interaction.options.getInteger('amount',true);
      const deleted=await interaction.channel.bulkDelete(amount,true);
      return interaction.reply({content:deleted.size+' message(s) récent(s) supprimé(s). Les messages trop anciens ne peuvent pas être supprimés en masse.',ephemeral:true});
    }
    if(action==='lock' || action==='unlock') {
      requirePermission('ManageChannels');
      const channel=interaction.channel;
      if(!channel?.permissionOverwrites) throw new Error('Ce salon ne permet pas de modifier les permissions d’écriture.');
      await channel.permissionOverwrites.edit(interaction.guild.roles.everyone,{SendMessages:action==='lock'?false:null},reason);
      return interaction.reply({content:action==='lock'?'Salon verrouillé pour les membres @everyone.':'Salon déverrouillé pour les membres @everyone.'});
    }
    if(action==='slowmode') {
      requirePermission('ManageChannels');
      if(!interaction.channel?.setRateLimitPerUser) throw new Error('Ce salon ne prend pas en charge le mode lent.');
      const seconds=interaction.options.getInteger('seconds',true);
      await interaction.channel.setRateLimitPerUser(seconds,reason);
      return interaction.reply({content:'Mode lent réglé sur '+seconds+' seconde(s).'});
    }
    if(action==='role_add' || action==='role_remove') {
      requirePermission('ManageRoles');
      const target=await getTarget();
      const role=interaction.options.getRole('role',true);
      if(role.id===interaction.guild.id || role.managed || role.comparePositionTo(botMember.roles.highest)>=0) throw new Error('Le bot ne peut pas gérer ce rôle (rôle géré ou hiérarchie trop élevée).');
      if(caller.id!==interaction.guild.ownerId && role.comparePositionTo(caller.roles.highest)>=0) throw new Error('La hiérarchie des rôles t’empêche de gérer ce rôle.');
      if(action==='role_add') await target.roles.add(role,reason); else await target.roles.remove(role,reason);
      return interaction.reply({content:action==='role_add'?'Rôle ajouté.':'Rôle retiré.',allowedMentions:{parse:[]}});
    }
  }
  client.on('interactionCreate', async interaction => {
    if(!interaction.isChatInputCommand()) return;
    try {
      if(interaction.commandName==='voice') return await handleVoiceCommand(interaction);
      if(interaction.commandName==='mod') return await handleModerationCommand(interaction);
      const custom=db.prepare('SELECT commands_json FROM bot_custom_scripts WHERE user_id=? AND slot=? AND enabled=1').all(userId,slot).flatMap(row=>{try{return JSON.parse(row.commands_json).filter(c=>c.prefix==='slash');}catch{return [];}});
      const installed=db.prepare(`SELECT s.content FROM scripts s JOIN bot_installs i ON i.script_id=s.id WHERE i.user_id=? AND i.slot=? AND s.approved=1 AND s.type='bot'`).all(userId,slot).flatMap(row=>{try{return clean(JSON.parse(row.content)).commands;}catch{return [];}});
      const command=[...custom,...installed].find(item=>item.name===interaction.commandName);
      if(!command) return interaction.reply({content:'Cette commande n’est plus disponible.',ephemeral:true});
      await interaction.reply({content:String(command.reply||'Commande exécutée.'),allowedMentions:{parse:[]}});
    } catch(error) {
      console.error('[Lunaria] Erreur commande slash '+interaction.commandName+':',error.stack||error.message);
      if(interaction.deferred) await interaction.editReply('Impossible de terminer la commande : '+String(error.message||'erreur inconnue').slice(0,250)).catch(()=>{});
      else if(!interaction.replied) await interaction.reply({content:'Une erreur est survenue pendant cette commande.',ephemeral:true}).catch(()=>{});
    }
  });
  client.on('shardReady', markConnected);
  client.on('shardDisconnect', () => {
    connectedAt.delete(botKey(userId,slot));
    db.prepare('UPDATE bot_slots SET connected_at=NULL WHERE user_id=? AND slot=?').run(userId,slot);
  });
  async function sendMemberNotice(member, kind) {
    if (!member.guild) return;
    const rows=db.prepare(`SELECT s.content FROM scripts s JOIN bot_installs i ON i.script_id=s.id
      WHERE i.user_id=? AND i.slot=? AND s.approved=1 AND s.type='bot'`).all(userId,slot);
    for (const row of rows) {
      let cfg; try { cfg=clean(JSON.parse(row.content)); } catch { continue; }
      const channelId=kind==='welcome'?cfg.welcomeChannelId:cfg.farewellChannelId;
      const template=kind==='welcome'?cfg.welcomeMessage:cfg.farewellMessage;
      if(!channelId || !template) continue;
      const channel=await member.guild.channels.fetch(channelId).catch(()=>null);
      if(!channel?.isTextBased() || !channel.send) continue;
      const message=template.replace(/\{user\}/g,member.user.username).replace(/\{server\}/g,member.guild.name);
      await channel.send({content:message,allowedMentions:{parse:[]}}).catch(()=>{});
    }
  }
  client.on('guildMemberAdd', async member => {
  const getSetting=(key,fallback)=>db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback;
  const channel=member.guild.systemChannel;
  if(getSetting('anti_bot','true')==='true' && member.user.bot) {
    if(channel?.isTextBased() && channel.send) await channel.send({content:'⚠️ Un compte bot vient de rejoindre le serveur. Vérifie son autorisation avant de lui attribuer des accès.',allowedMentions:{parse:[]}}).catch(()=>{});
    return;
  }
  if(getSetting('anti_raid','true')==='true') {
    const now=Date.now(), windowMs=Math.max(5,Math.min(120,Number(getSetting('raid_window_seconds','20'))||20))*1000;
    const limit=Math.max(3,Math.min(30,Number(getSetting('raid_join_limit','8'))||8));
    const key=member.guild.id, recent=(joinWindows.get(key)||[]).filter(t=>now-t<windowMs);
    recent.push(now); joinWindows.set(key,recent); const lastAlert=raidAlertAt.get(key)||0;
    if(recent.length>=limit && now-lastAlert>120000) {
      raidAlertAt.set(key,now);
      if(channel?.isTextBased() && channel.send) await channel.send({content:'🚨 Pic d’arrivées détecté : '+recent.length+' membres ont rejoint en '+Math.round(windowMs/1000)+' secondes. Vérifie les invitations et les nouveaux comptes.',allowedMentions:{parse:[]}}).catch(()=>{});
    }
  }
  await sendMemberNotice(member,'welcome');
});
  client.on('guildMemberRemove', member => sendMemberNotice(member,'farewell'));
  client.on('messageCreate', async m => {
    try {
      if (m.author.bot || !m.guild) return;
      const rawContent=String(m.content||'').trim();
      if (!rawContent) {
        console.warn('[Lunaria] Message reçu sans contenu lisible. Vérifie l’intention privilégiée Message Content Intent dans le portail Discord. Bot '+userId+':'+slot);
        return;
      }
      const scripts = db.prepare(`SELECT s.content FROM scripts s JOIN bot_installs i ON i.script_id=s.id
        WHERE i.user_id=? AND i.slot=? AND s.approved=1 AND s.type='bot'`).all(userId, slot)
        .map(r => { try { return clean(JSON.parse(r.content)); } catch(error) { console.error('[Lunaria] Script associé invalide:',error.message); return null; } })
        .filter(Boolean);
      const text = rawContent.toLowerCase().replace(/\s+/g,' ').trim();
      const commandText = text.replace(new RegExp('^<@!?'+client.user.id+'\\s*>\\s*'),'').replace(/^!/, '').trim();
      const who = m.guild.id + ':' + m.author.id, now = Date.now();
      const times = [...(recent.get(who) || []).filter(t => now - t < 5000), now];
      recent.set(who, times);
      const protectedMember = m.member?.permissions.has('ManageMessages');
      const blocked = !protectedMember && scripts.some(s =>
        (s.antiLink && /https?:\/\/|discord\.gg\//.test(text)) ||
        (s.antiSpam && times.length > 5) || (s.badWords||[]).some(w => text.includes(w)));
      if (blocked) { await m.delete().catch(error => console.warn('[Lunaria] Suppression impossible:',error.message)); return; }
      const customCommands=db.prepare('SELECT commands_json FROM bot_custom_scripts WHERE user_id=? AND slot=? AND enabled=1').all(userId,slot)
        .flatMap(row=>{try{return JSON.parse(row.commands_json);}catch(error){console.error('[Lunaria] Commandes JS enregistrées invalides:',error.message);return [];}});
      const command = customCommands.find(c=>{const name=String(c.name||'').toLowerCase();if(c.prefix==='slash')return false;if(c.prefix==='none')return text===name;if(c.prefix==='?')return text.startsWith('?'+name);return text.startsWith('!'+name);});
      if (command) {
        await m.reply({content:String(command.reply||''),allowedMentions:{parse:[]}})
          .catch(error=>console.error('[Lunaria] Réponse de commande impossible ('+command.name+'):',error.message));
      }
    } catch(error) {
      console.error('[Lunaria] Erreur du gestionnaire messageCreate pour '+userId+':'+slot+':',error.stack||error.message);
    }
  });
  await client.login(decrypt(encrypted));
  bots.set(botKey(userId, slot), client);
}
function getProfile(userId, slot) {
  const client = bots.get(botKey(userId, slot));
  if (!client?.isReady()) return { slot, online: false, uptimeMs: 0, connectedSince: null };
  const startedAt=connectedAt.get(botKey(userId,slot)) || Date.now();
  return { slot, online: true, uptimeMs: Math.max(0,Date.now()-startedAt), connectedSince: startedAt,
    id: client.user.id, tag: client.user.tag, avatar: client.user.displayAvatarURL(), servers: client.guilds.cache.size };
}
const defaultScripts = [
  ['Bienvenue & aide','10 commandes utiles : aide, présentation, règles et liens de la communauté.','bot',{commands:[['help','Voici les commandes disponibles : !help, !rules, !about, !ping, !server, !member, !invite, !support, !report, !thanks.'],['rules','Consulte les règles de ton serveur et respecte les autres membres.'],['about','Je suis un bot configuré avec Lunaria.'],['ping','Pong ! Le bot répond correctement.'],['server','Bienvenue sur ce serveur !'],['member','Bienvenue dans la communauté !'],['invite','Demande à un administrateur le lien d’invitation officiel.'],['support','Contacte un modérateur si tu as besoin d’aide.'],['report','Pour signaler un problème, contacte l’équipe de modération.'],['thanks','Avec plaisir !']].map(([name,reply])=>({name,reply}))}],
  ['Accueil des nouveaux','10 réponses pour accompagner les nouveaux membres.','bot',{commands:[['welcome','Bienvenue parmi nous !'],['start','Commence par lire les règles du serveur.'],['guide','Le guide de la communauté est disponible auprès des modérateurs.'],['roles','Demande les rôles disponibles à un modérateur.'],['events','Consulte les annonces pour connaître les événements.'],['faq','La FAQ répond aux questions les plus fréquentes.'],['language','Merci de discuter dans la langue prévue par ce salon.'],['profile','Présente-toi si tu le souhaites, sans partager de données privées.'],['links','Utilise uniquement les liens officiels communiqués par l’équipe.'],['goodbye','À bientôt et prends soin de toi !']].map(([name,reply])=>({name,reply}))}],
  ['Outils communautaires','10 commandes pour les échanges et l’entraide.','bot',{commands:[['idea','Merci pour ton idée ! L’équipe pourra l’examiner.'],['suggest','Dépose ta suggestion dans l’espace prévu par les administrateurs.'],['question','Pose ta question clairement et évite de publier des informations personnelles.'],['feedback','Merci pour ton retour !'],['vote','Les votes importants sont annoncés par l’équipe.'],['topic','Propose un sujet de discussion respectueux.'],['creator','Crédits : communauté Lunaria.'],['status','Le statut du bot est disponible dans le tableau de bord Lunaria.'],['rules2','Les règles s’appliquent à tous les membres.'],['thanks2','Merci de contribuer à la communauté !']].map(([name,reply])=>({name,reply}))}],
  ['Modération douce','10 commandes de rappel et de médiation.','bot',{commands:[['calm','Merci de garder un ton respectueux.'],['warn','Rappel : merci de respecter les règles.'],['appeal','Pour contester une décision, contacte l’équipe de modération.'],['cleanhelp','Les actions de nettoyage doivent être réalisées par un modérateur autorisé.'],['slowmode','Un modérateur peut activer le mode lent si nécessaire.'],['lockhelp','Seuls les rôles autorisés peuvent gérer les accès.'],['case','Les signalements sont examinés par l’équipe.'],['modhelp','Contacte un modérateur pour obtenir de l’aide.'],['timeouthelp','Les sanctions doivent rester proportionnées et vérifiables.'],['review','Une décision de modération peut être réexaminée par l’équipe.']].map(([name,reply])=>({name,reply}))}],
  ['Événements','10 commandes pour organiser des activités.','bot',{commands:[['event','Les événements sont annoncés par les organisateurs.'],['calendar','Consulte les annonces pour le calendrier.'],['join','Demande les modalités de participation à un organisateur.'],['teams','Les équipes sont formées selon les règles de l’événement.'],['score','Les résultats validés sont publiés par les organisateurs.'],['prize','Les récompenses éventuelles sont précisées dans l’annonce.'],['rules-event','Lis les règles de l’événement avant de participer.'],['schedule','Le programme est communiqué par les organisateurs.'],['cancel','Préviens l’équipe si tu ne peux plus participer.'],['recap','Un récapitulatif est publié après l’événement.']].map(([name,reply])=>({name,reply}))}],
  ['Aide & support','10 commandes de support et de documentation.','bot',{commands:[['ticket','Explique ton problème à un membre de l’équipe.'],['bug','Décris le bug sans inclure de mot de passe ni de jeton.'],['docs','Consulte la documentation officielle du projet.'],['privacy','Ne partage jamais tes identifiants ou informations sensibles.'],['account','Les problèmes de compte doivent être traités par le support officiel.'],['reset','Le bot ne peut pas réinitialiser ton mot de passe.'],['reportbug','Merci de signaler le bug avec les étapes pour le reproduire.'],['contact','Utilise les coordonnées officielles de la communauté.'],['statushelp','Vérifie le tableau de bord pour l’état des services.'],['resolved','Merci de confirmer si ton problème est résolu.']].map(([name,reply])=>({name,reply}))}],
  ['Communauté & rôles','10 commandes de découverte et de participation.','bot',{commands:[['community','Bienvenue dans notre communauté !'],['rolesinfo','Les rôles disponibles sont présentés par les administrateurs.'],['rulesinfo','Merci de lire les règles avant de participer.'],['introduce','Tu peux te présenter sans partager d’informations privées.'],['share','Partage uniquement du contenu autorisé et respectueux.'],['collab','Les propositions de collaboration sont examinées par l’équipe.'],['faqinfo','Consulte la FAQ ou demande de l’aide à un modérateur.'],['languageinfo','Merci de respecter les consignes linguistiques.'],['feedbackinfo','Les retours constructifs sont les bienvenus.'],['goodnight','Bonne soirée à toute la communauté !']].map(([name,reply])=>({name,reply}))}],
  ['Utilitaires','10 commandes simples et sans accès aux données privées.','bot',{commands:[['time','L’heure affichée dépend de la configuration du serveur.'],['helpme','Décris ce dont tu as besoin à l’équipe.'],['hello','Salut !'],['thanks3','Merci !'],['rules3','N’oublie pas de consulter les règles.'],['ping2','Pong !'],['aboutbot','Bot communautaire géré depuis Lunaria.'],['support2','Le support est assuré par les responsables du serveur.'],['suggest2','Merci pour ta suggestion.'],['bye','À bientôt !']].map(([name,reply])=>({name,reply}))}],
  ['Sécurité des membres','10 rappels pour protéger les comptes et les données.','bot',{commands:[['password','Ne communique jamais ton mot de passe, même à un modérateur.'],['token','Ne partage jamais le jeton d’un bot.'],['2fa','Active l’authentification à deux facteurs sur tes comptes.'],['phishing','Méfie-toi des liens inattendus et vérifie leur domaine.'],['verify','La vérification doit passer par les outils officiels du serveur.'],['privacy2','Évite de publier ton adresse ou tes informations personnelles.'],['scam','Signale les tentatives d’arnaque à un modérateur.'],['secure','Utilise un mot de passe unique et robuste.'],['official','Privilégie les sites et applications officiels.'],['safety','En cas de doute, ne clique pas et demande conseil.']].map(([name,reply])=>({name,reply}))}],
  ['Créateurs & projets','10 commandes pour mettre en avant les projets.','bot',{commands:[['project','Présente ton projet sans publier de secrets ni de clés.'],['portfolio','Partage un portfolio public que tu es autorisé à diffuser.'],['credits','Pense à créditer les auteurs des ressources utilisées.'],['collab2','Décris les compétences recherchées pour collaborer.'],['release','Annonce les nouveautés de ton projet.'],['feedback2','Les retours constructifs aident à progresser.'],['opensource','Respecte la licence du dépôt avant toute réutilisation.'],['github','Partage le lien de ton dépôt public.'],['demo','Ajoute une démonstration non sensible de ton projet.'],['thanks4','Merci de faire vivre les projets de la communauté !']].map(([name,reply])=>({name,reply}))}],
  ['Anti-liens indésirables','Filtre défensif des liens publiés par les membres.','protect',{antiLink:true,antiSpam:false,badWords:[]}],
  ['Anti-spam','Limite les rafales de messages répétitifs.','protect',{antiLink:false,antiSpam:true,badWords:[]}],
  ['Filtre de termes','Filtre configurable de termes interdits par les modérateurs.','protect',{antiLink:false,antiSpam:false,badWords:['terme_a_configurer']}],
  ['Protection combinée','Associe le filtre de liens et la limitation du spam.','protect',{antiLink:true,antiSpam:true,badWords:[]}],
  ['Liens d’invitation','Réduit la diffusion de liens d’invitation non autorisés.','protect',{antiLink:true,antiSpam:false,badWords:[]}],
  ['Rappels anti-hameçonnage','Rappels de prudence et filtre de liens configurable.','protect',{antiLink:true,antiSpam:false,badWords:['mot_de_passe','login-gratuit']}],
  ['Anti-flood renforcé','Détecte les envois trop rapides selon la règle intégrée.','protect',{antiLink:false,antiSpam:true,badWords:[]}],
  ['Filtre communautaire','Exemple de liste de termes à personnaliser par les admins.','protect',{antiLink:false,antiSpam:false,badWords:['terme_interdit_1','terme_interdit_2']}],
  ['Protection des liens','Bloque les liens externes dans les messages des membres.','protect',{antiLink:true,antiSpam:true,badWords:[]}],
  ['Base de sécurité','Base de modération à activer et ajuster selon les règles du serveur.','protect',{antiLink:true,antiSpam:true,badWords:['terme_a_configurer']}]
];
function seedDefaultScripts() {
  const owner=db.prepare("SELECT id FROM users WHERE role='owner'").get();
  if(!owner) return;
  const insert=db.prepare("INSERT INTO scripts(author_id,title,description,type,content,approved,visibility) VALUES(?,?,?,?,?,1,'community')");
  const find=db.prepare('SELECT id FROM scripts WHERE author_id=? AND title=? AND type=?');
  const groups=['bot','protect'];
  const tx=db.transaction(()=>{
    for(const type of groups) {
      const legacy=defaultScripts.filter(item=>item[2]===type);
      const oldNames=legacy.map(item=>item[0]);
      const oldRows=oldNames.length
        ? db.prepare("SELECT id,title FROM scripts WHERE author_id=? AND type=? AND title IN ("+oldNames.map(()=>'?').join(',')+")").all(owner.id,type,...oldNames)
        : [];
      let content;
      if(type==='bot') {
        content=clean({category:'Commandes générales',icon:'✨',commands:legacy.flatMap(item=>clean(item[3]).commands)});
      } else {
        const configs=legacy.map(item=>clean(item[3]));
        content=clean({
          category:'Protection complète',icon:'🛡️',commands:[],
          antiLink:configs.some(x=>x.antiLink),
          antiSpam:configs.some(x=>x.antiSpam),
          badWords:[]
        });
      }
      const title=type==='bot'?'Lunaria Bot':'Lunaria Protect';
      let target=find.get(owner.id,title,type);
      if(!target) {
        const result=insert.run(owner.id,title,
          type==='bot'?'Pack unique regroupant les commandes générales, communautaires, outils et réponses.':'Pack unique regroupant les protections anti-liens, anti-spam et filtres configurables.',
          type,JSON.stringify(content));
        target={id:Number(result.lastInsertRowid)};
      }
      for(const old of oldRows) {
        if(old.id===target.id) continue;
        db.prepare('INSERT OR IGNORE INTO bot_installs(user_id,slot,script_id) SELECT user_id,slot,? FROM bot_installs WHERE script_id=?').run(target.id,old.id);
        db.prepare('INSERT OR IGNORE INTO installs(user_id,script_id) SELECT user_id,? FROM installs WHERE script_id=?').run(target.id,old.id);
        db.prepare('DELETE FROM scripts WHERE id=? AND author_id=?').run(old.id,owner.id);
      }
    }
  });
  const communityTitle='Communauté · 100 commandes';
  const existingCommunity=find.get(owner.id,communityTitle,'protect');
  {
    const commands=[{"name":"welcome","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue dans la communauté !"},{"name":"rules","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de consulter les règles épinglées du serveur."},{"name":"about","description":"Commande communautaire polyvalente.","question":"","reply":"Lunaria est là pour faciliter les échanges communautaires."},{"name":"ping","description":"Commande communautaire polyvalente.","question":"","reply":"Pong ! Le bot répond correctement."},{"name":"server","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue sur ce serveur !"},{"name":"member","description":"Commande communautaire polyvalente.","question":"","reply":"Présente-toi si tu le souhaites, sans publier d'informations personnelles."},{"name":"invite","description":"Commande communautaire polyvalente.","question":"","reply":"Demande le lien officiel à un administrateur."},{"name":"support","description":"Commande communautaire polyvalente.","question":"","reply":"Explique ton besoin dans le salon de support prévu."},{"name":"report","description":"Commande communautaire polyvalente.","question":"","reply":"Pour signaler un problème, contacte un modérateur."},{"name":"thanks","description":"Commande communautaire polyvalente.","question":"","reply":"Avec plaisir, merci de participer !"},{"name":"idea","description":"Commande communautaire polyvalente.","question":"","reply":"Merci pour ton idée, l'équipe pourra l'étudier."},{"name":"suggest","description":"Commande communautaire polyvalente.","question":"","reply":"Partage ta suggestion dans le salon dédié."},{"name":"question","description":"Commande communautaire polyvalente.","question":"","reply":"Pose ta question clairement et avec respect."},{"name":"feedback","description":"Commande communautaire polyvalente.","question":"","reply":"Merci pour ton retour constructif."},{"name":"vote","description":"Commande communautaire polyvalente.","question":"","reply":"Les votes sont organisés par les responsables du serveur."},{"name":"topic","description":"Commande communautaire polyvalente.","question":"","reply":"Propose un sujet de discussion positif."},{"name":"creator","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de contribuer à la communauté."},{"name":"status","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte les annonces officielles pour les informations de statut."},{"name":"calm","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de garder un ton respectueux."},{"name":"warn","description":"Commande communautaire polyvalente.","question":"","reply":"Rappel amical : respecte les règles communes."},{"name":"appeal","description":"Commande communautaire polyvalente.","question":"","reply":"Pour contester une décision, contacte l'équipe de modération."},{"name":"modhelp","description":"Commande communautaire polyvalente.","question":"","reply":"Un modérateur peut t'aider si nécessaire."},{"name":"review","description":"Commande communautaire polyvalente.","question":"","reply":"Les décisions peuvent être réexaminées par l'équipe."},{"name":"event","description":"Commande communautaire polyvalente.","question":"","reply":"Les événements sont annoncés dans le salon dédié."},{"name":"calendar","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte les annonces pour le calendrier."},{"name":"join","description":"Commande communautaire polyvalente.","question":"","reply":"Demande les modalités de participation à un organisateur."},{"name":"teams","description":"Commande communautaire polyvalente.","question":"","reply":"Les équipes sont formées selon les règles de l'événement."},{"name":"score","description":"Commande communautaire polyvalente.","question":"","reply":"Les résultats validés sont publiés par les organisateurs."},{"name":"schedule","description":"Commande communautaire polyvalente.","question":"","reply":"Un récapitulatif est partagé après l'événement."},{"name":"recap","description":"Commande communautaire polyvalente.","question":"","reply":"Explique ton problème au support sans envoyer de données privées."},{"name":"ticket","description":"Commande communautaire polyvalente.","question":"","reply":"Décris le bug et les étapes pour le reproduire."},{"name":"bug","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte la documentation officielle du projet."},{"name":"docs","description":"Commande communautaire polyvalente.","question":"","reply":"Ne partage jamais ton mot de passe ni tes informations sensibles."},{"name":"privacy","description":"Commande communautaire polyvalente.","question":"","reply":"Les demandes liées au compte passent par le support officiel."},{"name":"account","description":"Commande communautaire polyvalente.","question":"","reply":"Utilise uniquement les coordonnées officielles de la communauté."},{"name":"contact","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de confirmer si ton problème est résolu."},{"name":"resolved","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue dans notre communauté !"},{"name":"community","description":"Commande communautaire polyvalente.","question":"","reply":"Les rôles disponibles sont présentés par les administrateurs."},{"name":"roles","description":"Commande communautaire polyvalente.","question":"","reply":"Tu peux te présenter sans partager de données personnelles."},{"name":"introduce","description":"Commande communautaire polyvalente.","question":"","reply":"Partage uniquement du contenu que tu as le droit de diffuser."},{"name":"share","description":"Commande communautaire polyvalente.","question":"","reply":"Les propositions de collaboration sont les bienvenues."},{"name":"collab","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte la FAQ ou demande de l'aide à un modérateur."},{"name":"faq","description":"Commande communautaire polyvalente.","question":"","reply":"Respecte les consignes linguistiques du serveur."},{"name":"language","description":"Commande communautaire polyvalente.","question":"","reply":"Bonne soirée et à bientôt !"},{"name":"goodnight","description":"Commande communautaire polyvalente.","question":"","reply":"L'heure dépend du fuseau configuré sur ton appareil."},{"name":"time","description":"Commande communautaire polyvalente.","question":"","reply":"Salut !"},{"name":"hello","description":"Commande communautaire polyvalente.","question":"","reply":"À bientôt !"},{"name":"bye","description":"Commande communautaire polyvalente.","question":"","reply":"Ne communique jamais ton mot de passe."},{"name":"password","description":"Commande communautaire polyvalente.","question":"","reply":"Ne partage jamais le jeton d'un bot."},{"name":"token","description":"Commande communautaire polyvalente.","question":"","reply":"Active la double authentification lorsque c'est possible."},{"name":"2fa","description":"Commande communautaire polyvalente.","question":"","reply":"Vérifie toujours le domaine des liens inattendus."},{"name":"phishing","description":"Commande communautaire polyvalente.","question":"","reply":"Utilise les outils officiels de vérification."},{"name":"verify","description":"Commande communautaire polyvalente.","question":"","reply":"Signale les tentatives d'arnaque à un modérateur."},{"name":"scam","description":"Commande communautaire polyvalente.","question":"","reply":"Choisis un mot de passe unique et robuste."},{"name":"secure","description":"Commande communautaire polyvalente.","question":"","reply":"Privilégie les sites et applications officiels."},{"name":"official","description":"Commande communautaire polyvalente.","question":"","reply":"Présente ton projet sans publier de secrets."},{"name":"project","description":"Commande communautaire polyvalente.","question":"","reply":"Partage uniquement un portfolio public autorisé."},{"name":"portfolio","description":"Commande communautaire polyvalente.","question":"","reply":"Pense à créditer les auteurs des ressources."},{"name":"credits","description":"Commande communautaire polyvalente.","question":"","reply":"Annonce les nouveautés dans le salon prévu."},{"name":"release","description":"Commande communautaire polyvalente.","question":"","reply":"Respecte la licence avant de réutiliser un dépôt."},{"name":"opensource","description":"Commande communautaire polyvalente.","question":"","reply":"Partage le lien de ton dépôt public."},{"name":"github","description":"Commande communautaire polyvalente.","question":"","reply":"Ajoute une démonstration sans données sensibles."},{"name":"demo","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue dans la communauté !"},{"name":"rulesinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de consulter les règles épinglées du serveur."},{"name":"rolesinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Lunaria est là pour faciliter les échanges communautaires."},{"name":"welcomeinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Pong ! Le bot répond correctement."},{"name":"helpme","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue sur ce serveur !"},{"name":"thanksinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Présente-toi si tu le souhaites, sans publier d'informations personnelles."},{"name":"poll","description":"Commande communautaire polyvalente.","question":"","reply":"Demande le lien officiel à un administrateur."},{"name":"pollcreate","description":"Commande communautaire polyvalente.","question":"","reply":"Explique ton besoin dans le salon de support prévu."},{"name":"pollend","description":"Commande communautaire polyvalente.","question":"","reply":"Pour signaler un problème, contacte un modérateur."},{"name":"announce","description":"Commande communautaire polyvalente.","question":"","reply":"Avec plaisir, merci de participer !"},{"name":"announcement","description":"Commande communautaire polyvalente.","question":"","reply":"Merci pour ton idée, l'équipe pourra l'étudier."},{"name":"reminder","description":"Commande communautaire polyvalente.","question":"","reply":"Partage ta suggestion dans le salon dédié."},{"name":"birthday","description":"Commande communautaire polyvalente.","question":"","reply":"Pose ta question clairement et avec respect."},{"name":"level","description":"Commande communautaire polyvalente.","question":"","reply":"Merci pour ton retour constructif."},{"name":"rank","description":"Commande communautaire polyvalente.","question":"","reply":"Les votes sont organisés par les responsables du serveur."},{"name":"leaderboard","description":"Commande communautaire polyvalente.","question":"","reply":"Propose un sujet de discussion positif."},{"name":"profileinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de contribuer à la communauté."},{"name":"serverinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte les annonces officielles pour les informations de statut."},{"name":"membercount","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de garder un ton respectueux."},{"name":"botinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Rappel amical : respecte les règles communes."},{"name":"uptime","description":"Commande communautaire polyvalente.","question":"","reply":"Pour contester une décision, contacte l'équipe de modération."},{"name":"suggestion","description":"Commande communautaire polyvalente.","question":"","reply":"Un modérateur peut t'aider si nécessaire."},{"name":"ideahelp","description":"Commande communautaire polyvalente.","question":"","reply":"Les décisions peuvent être réexaminées par l'équipe."},{"name":"feedbackhelp","description":"Commande communautaire polyvalente.","question":"","reply":"Les événements sont annoncés dans le salon dédié."},{"name":"reporthelp","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte les annonces pour le calendrier."},{"name":"supporthelp","description":"Commande communautaire polyvalente.","question":"","reply":"Demande les modalités de participation à un organisateur."},{"name":"safety","description":"Commande communautaire polyvalente.","question":"","reply":"Les équipes sont formées selon les règles de l'événement."},{"name":"respect","description":"Commande communautaire polyvalente.","question":"","reply":"Les résultats validés sont publiés par les organisateurs."},{"name":"moderation","description":"Commande communautaire polyvalente.","question":"","reply":"Un récapitulatif est partagé après l'événement."},{"name":"appealhelp","description":"Commande communautaire polyvalente.","question":"","reply":"Explique ton problème au support sans envoyer de données privées."},{"name":"staff","description":"Commande communautaire polyvalente.","question":"","reply":"Décris le bug et les étapes pour le reproduire."},{"name":"team","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte la documentation officielle du projet."},{"name":"faqinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Ne partage jamais ton mot de passe ni tes informations sensibles."},{"name":"guide","description":"Commande communautaire polyvalente.","question":"","reply":"Les demandes liées au compte passent par le support officiel."},{"name":"start","description":"Commande communautaire polyvalente.","question":"","reply":"Utilise uniquement les coordonnées officielles de la communauté."},{"name":"goodbye","description":"Commande communautaire polyvalente.","question":"","reply":"Merci de confirmer si ton problème est résolu."},{"name":"welcome2","description":"Commande communautaire polyvalente.","question":"","reply":"Bienvenue dans notre communauté !"},{"name":"communityinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Les rôles disponibles sont présentés par les administrateurs."},{"name":"eventinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Tu peux te présenter sans partager de données personnelles."},{"name":"calendarinfo","description":"Commande communautaire polyvalente.","question":"","reply":"Partage uniquement du contenu que tu as le droit de diffuser."},{"name":"links","description":"Commande communautaire polyvalente.","question":"","reply":"Les propositions de collaboration sont les bienvenues."},{"name":"resources","description":"Commande communautaire polyvalente.","question":"","reply":"Consulte la FAQ ou demande de l'aide à un modérateur."}];
    const content=clean({category:'Communauté',icon:'🌐',commands:commands.slice(0,100),antiLink:false,antiSpam:false,badWords:[]});
    if(!existingCommunity) {
      insert.run(owner.id,communityTitle,'Pack communautaire de 100 commandes : accueil, entraide, événements, sécurité, idées et outils.', 'protect', JSON.stringify(content));
    } else {
      let savedCount=0;
      try { savedCount=JSON.parse(db.prepare('SELECT content FROM scripts WHERE id=?').get(existingCommunity.id).content).commands?.length||0; } catch {}
      if(savedCount<100) {
        db.prepare('UPDATE scripts SET description=?,content=?,approved=1,visibility=\'community\' WHERE id=? AND author_id=?')
          .run('Pack communautaire de 100 commandes : accueil, entraide, événements, sécurité, idées et outils.',JSON.stringify(content),existingCommunity.id,owner.id);
      }
    }
  }
  tx();
}

function registerRoutes(app, route) {
  seedDefaultScripts();
  async function restartForScriptChange(userId,slot) {
    const saved=db.prepare('SELECT token FROM bot_slots WHERE user_id=? AND slot=?').get(userId,slot);
    if(saved?.token) { try { await start(userId,slot,saved.token); } catch(error) { console.error('[Lunaria] Redémarrage après modification du script impossible:',error.message); } }
  }
  route('get', '/bots', (req, user) => [1,2,3].map(slot => getProfile(user.id, slot)));
  route('get', '/bots/:slot/custom-scripts', (req,user) => {
    const slot=Number(req.params.slot); if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    return db.prepare('SELECT id,title,source,commands_json,enabled,created_at,updated_at FROM bot_custom_scripts WHERE user_id=? AND slot=? ORDER BY id DESC').all(user.id,slot).map(row=>({...row,commandCount:JSON.parse(row.commands_json).length,charCount:Array.from(row.source).length}));
  });
  route('post', '/bots/:slot/custom-scripts/check', (req,user) => {
    const slot=Number(req.params.slot); if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    const checked=parseLunariaJavaScript(req.body?.source,user), bot=getProfile(user.id,slot);
    return {ok:true,commandCount:checked.commands.length,charCount:checked.size,limit:checked.limit,botName:bot.tag||('Emplacement '+slot),online:bot.online};
  });
  route('post','/bots/:slot/import-github',async(req,user)=>{
    const slot=Number(req.params.slot),body=req.body||{};
    if(![1,2,3].includes(slot))throw new Error('Emplacement invalide.');
    if(!db.prepare('SELECT 1 FROM bot_slots WHERE user_id=? AND slot=?').get(user.id,slot))throw new Error('Connecte d’abord un bot à cet emplacement.');
    const owner=String(body.owner||'').trim(),repo=String(body.repo||'').trim(),branch=String(body.branch||'').trim();
    if(!/^[A-Za-z0-9_.-]{1,100}$/.test(owner)||!/^[A-Za-z0-9_.-]{1,100}$/.test(repo)||!/^[A-Za-z0-9_.-]{1,100}$/.test(branch))throw new Error('Dépôt GitHub invalide.');
    const headers={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Lunaria-App'};
    const treeResponse=await fetch('https://api.github.com/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repo)+'/git/trees/'+encodeURIComponent(branch)+'?recursive=1',{headers,signal:AbortSignal.timeout(15000)});
    if(!treeResponse.ok)throw new Error('Impossible de lire le dépôt GitHub ('+treeResponse.status+').');
    const tree=await treeResponse.json(); if(tree.truncated)throw new Error('Dépôt trop volumineux : GitHub a tronqué la liste des fichiers.');
    const candidates=(tree.tree||[]).filter(f=>f.type==='blob'&&/\.(?:js|json)$/i.test(f.path)&&f.size<=100000).slice(0,60);
    const commands=[],sources=[],skipped=[];
    for(const file of candidates){
      const response=await fetch('https://api.github.com/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repo)+'/git/blobs/'+encodeURIComponent(file.sha),{headers,signal:AbortSignal.timeout(10000)});
      if(!response.ok){skipped.push(file.path);continue;}
      const blob=await response.json(); let source;
      try{source=Buffer.from(blob.content.replace(/\s/g,''),'base64').toString('utf8');}catch{skipped.push(file.path);continue;}
      let config=null;
      try{
        if(file.path.toLowerCase().endsWith('.json'))config=JSON.parse(source);
        else if(/^\s*module\.exports\s*=/.test(source)){
          const literal=source.replace(/^\s*module\.exports\s*=\s*/,'').trim().replace(/;\s*$/,'');
          config=JSON.parse(literal);
        }
      }catch{skipped.push(file.path);continue;}
      if(config&&Array.isArray(config.commands)){
        for(const command of config.commands){
          const name=String(command?.name||'').toLowerCase(),reply=String(command?.reply||'');
          if(/^[a-z0-9_-]{1,30}$/.test(name)&&reply.trim()&&reply.length<=1500&&!commands.some(c=>c.name===name))
            commands.push({name,reply,description:String(command.description||'Commande importée depuis GitHub').slice(0,240)});
        }
        sources.push(file.path);
      }else skipped.push(file.path);
      if(commands.length>=100)break;
    }
    if(!commands.length)throw new Error('Aucune commande Lunaria compatible trouvée. Le dépôt doit contenir un fichier JSON ou JavaScript avec module.exports = {"commands":[{"name":"ping","reply":"Pong !"}]}. Le code JavaScript arbitraire n’est jamais exécuté.');
    const source='module.exports = '+JSON.stringify({commands},null,2)+';';
    const checked=parseLunariaJavaScript(source,user);
    const title=('GitHub · '+owner+'/'+repo).slice(0,60),now=Date.now();
    const result=db.prepare('INSERT INTO bot_custom_scripts(user_id,slot,title,source,commands_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(user.id,slot,title,source,JSON.stringify(checked.commands),now,now);
    await restartForScriptChange(user.id,slot);
    return {ok:true,id:Number(result.lastInsertRowid),commandCount:commands.length,filesImported:sources,filesSkipped:skipped.length,status:'Import terminé et commandes slash synchronisées.'};
  });
  route('post', '/bots/:slot/custom-scripts', async (req,user) => {
    const slot=Number(req.params.slot), body=req.body||{};
    if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    if(db.prepare("SELECT value FROM settings WHERE key='tokens_locked'").get()?.value==='true') throw new Error('L’ajout de nouveaux tokens est temporairement verrouillé par l’Owner.');
    if(!db.prepare('SELECT 1 FROM bot_slots WHERE user_id=? AND slot=?').get(user.id,slot)) throw new Error('Connecte d’abord un bot à cet emplacement.');
    const title=String(body.title||'').trim().slice(0,60); if(!title) throw new Error('Donne un nom à ton script.');
    const checked=parseLunariaJavaScript(body.source,user), now=Date.now();
    const result=db.prepare('INSERT INTO bot_custom_scripts(user_id,slot,title,source,commands_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(user.id,slot,title,body.source,JSON.stringify(checked.commands),now,now);
    await restartForScriptChange(user.id,slot);
    const bot=getProfile(user.id,slot);
    return {id:Number(result.lastInsertRowid),title,commandCount:checked.commands.length,charCount:checked.size,limit:checked.limit,online:bot.online,status:bot.online?'BOT READY — '+bot.tag:'SCRIPT VALIDÉ — bot hors ligne, reconnecte-le pour tester'};
  });
  route('put', '/bots/:slot/custom-scripts/:id', async (req,user) => {
    const slot=Number(req.params.slot), id=Number(req.params.id), body=req.body||{};
    if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    if(!db.prepare('SELECT id FROM bot_custom_scripts WHERE id=? AND user_id=? AND slot=?').get(id,user.id,slot)) throw new Error('Script introuvable.');
    const title=String(body.title||'').trim().slice(0,60); if(!title) throw new Error('Donne un nom à ton script.');
    const checked=parseLunariaJavaScript(body.source,user);
    db.prepare('UPDATE bot_custom_scripts SET title=?,source=?,commands_json=?,updated_at=? WHERE id=? AND user_id=? AND slot=?').run(title,body.source,JSON.stringify(checked.commands),Date.now(),id,user.id,slot);
    await restartForScriptChange(user.id,slot);
    const bot=getProfile(user.id,slot);
    return {id,title,commandCount:checked.commands.length,charCount:checked.size,limit:checked.limit,online:bot.online,status:bot.online?'BOT READY — '+bot.tag:'SCRIPT VALIDÉ — bot hors ligne, reconnecte-le pour tester'};
  });
  route('delete', '/bots/:slot/custom-scripts/:id', async (req,user) => {
    const slot=Number(req.params.slot); if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    db.prepare('DELETE FROM bot_custom_scripts WHERE id=? AND user_id=? AND slot=?').run(Number(req.params.id),user.id,slot);
    await restartForScriptChange(user.id,slot);
  });

  route('post', '/bots/:slot', async (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    if(db.prepare("SELECT value FROM settings WHERE key='tokens_locked'").get()?.value==='true') throw new Error('L’ajout de nouveaux tokens est temporairement verrouillé par l’Owner.');
    const raw = String(req.body?.token || '').trim();
    if (!raw || raw.length > 200) throw new Error('Token du bot manquant ou invalide');
    const encrypted = encrypt(raw);
    try { await start(user.id, slot, encrypted); }
    catch { throw new Error('Connexion refusée : vérifie le token du bot et les intents Discord nécessaires.'); }
    db.prepare('INSERT INTO bot_slots(user_id,slot,token,created_at,connected_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,slot) DO UPDATE SET token=excluded.token,created_at=excluded.created_at,connected_at=excluded.connected_at')
      .run(user.id, slot, encrypted, Date.now(), connectedAt.get(botKey(user.id,slot)) || null);
    if (slot === 1) db.prepare('UPDATE users SET token=NULL WHERE id=?').run(user.id);
    return getProfile(user.id, slot);
  });
  route('post', '/bots/:slot/restart', async (req,user) => {
    const slot=Number(req.params.slot);
    if(![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    const saved=db.prepare('SELECT token FROM bot_slots WHERE user_id=? AND slot=?').get(user.id,slot);
    if(!saved?.token) throw new Error('Aucun bot enregistré sur cet emplacement.');
    try { await start(user.id,slot,saved.token); }
    catch(error) { console.error('[Lunaria] Redémarrage bot impossible:',error.message); throw new Error('Redémarrage impossible. Vérifie le token et les paramètres Discord.'); }
    return getProfile(user.id,slot);
  });
  route('delete', '/bots/:slot', (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    stop(user.id, slot);
    db.prepare('DELETE FROM bot_slots WHERE user_id=? AND slot=?').run(user.id, slot);
    if (slot === 1) db.prepare('UPDATE users SET token=NULL WHERE id=?').run(user.id);
    db.prepare('DELETE FROM bot_installs WHERE user_id=? AND slot=?').run(user.id, slot);
  });
  route('get', '/bots/:slot/scripts', (req, user) => {
    const slot = Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    return db.prepare(`SELECT s.id,s.title,s.description,s.type,s.content,s.approved,
      EXISTS(SELECT 1 FROM bot_installs i WHERE i.user_id=? AND i.slot=? AND i.script_id=s.id) AS installed
      FROM scripts s WHERE (s.visibility='community' AND s.approved=1) OR s.author_id=? ORDER BY s.id DESC`)
      .all(user.id,slot,user.id).map(s=>({...s,content:JSON.parse(s.content)}));
  });
  route('post', '/bots/:slot/scripts/:id', async (req, user) => {
    const slot=Number(req.params.slot), id=Number(req.params.id);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    if (!db.prepare("SELECT 1 FROM scripts WHERE id=? AND approved=1 AND (visibility='community' OR author_id=?)").get(id,user.id)) throw new Error('Script indisponible');
    db.prepare('INSERT OR IGNORE INTO bot_installs(user_id,slot,script_id) VALUES(?,?,?)').run(user.id,slot,id);
    await restartForScriptChange(user.id,slot);
  });
  route('delete', '/bots/:slot/scripts/:id', async (req, user) => {
    const slot=Number(req.params.slot);
    if (![1,2,3].includes(slot)) throw new Error('Emplacement invalide');
    db.prepare('DELETE FROM bot_installs WHERE user_id=? AND slot=? AND script_id=?').run(user.id,slot,Number(req.params.id));
    await restartForScriptChange(user.id,slot);
  });
  route('get', '/scripts', (req,user) => db.prepare(`SELECT s.*,u.id AS authorId,u.name AS author,ROUND(COALESCE((SELECT AVG(rating) FROM script_ratings WHERE script_id=s.id),0),1) AS rating,(SELECT COUNT(*) FROM script_ratings WHERE script_id=s.id) AS ratingCount,(SELECT rating FROM script_ratings WHERE script_id=s.id AND rater_id=?) AS myRating,
    EXISTS(SELECT 1 FROM installs i WHERE i.user_id=? AND i.script_id=s.id) AS installed
    FROM scripts s JOIN users u ON u.id=s.author_id
    WHERE (s.visibility='community' AND s.approved=1) OR s.author_id=? OR (?=1 AND s.visibility='community') ORDER BY s.id DESC`)
    .all(user.id,user.id,user.id,user.role!=='member'?1:0).map(s=>({...s,content:JSON.parse(s.content)})));
  route('post', '/scripts', (req,user) => {
    const {title,description,type,content}=req.body||{};
    if(!title||!description) throw new Error('Titre et description obligatoires');
    const visibility=req.body.visibility==='private'?'private':'community';
    const config=validateScriptSize(clean(content),user,visibility);
    db.prepare('INSERT INTO scripts(author_id,title,description,type,content,approved,visibility) VALUES(?,?,?,?,?,?,?)')
      .run(user.id,String(title).slice(0,60),String(description).slice(0,300),type==='protect'?'protect':'bot',JSON.stringify(config),visibility==='private'||user.role!=='member'?1:0,visibility);
  });
  route('put', '/scripts/:id', (req,user) => {
    const id=Number(req.params.id), body=req.body||{};
    const current=db.prepare('SELECT * FROM scripts WHERE id=? AND author_id=?').get(id,user.id);
    if(!current) throw new Error('Script introuvable ou accès refusé');
    if(!body.title || !body.description) throw new Error('Titre et description obligatoires');
    const visibility=body.visibility==='private'?'private':'community';
    const config=validateScriptSize(clean(body.content),user,visibility);
    db.prepare('UPDATE scripts SET title=?,description=?,content=?,visibility=?,approved=? WHERE id=? AND author_id=?')
      .run(String(body.title).trim().slice(0,60),String(body.description).trim().slice(0,300),JSON.stringify(config),visibility,visibility==='private'||user.role!=='member'?1:0,id,user.id);
  });
  route('delete', '/scripts/:id', (req,user) => {
    const result=db.prepare('DELETE FROM scripts WHERE id=? AND author_id=?').run(Number(req.params.id),user.id);
    if(!result.changes) throw new Error('Script introuvable ou accès refusé');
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
    const visibility=req.body.visibility==='private'?'private':'community';
    const limit=scriptCharacterLimit(user,visibility);
    if(file.type!=='file' || !file.content || file.size>limit*4) throw new Error('Le fichier doit être un fichier JSON de '+limit+' caractères maximum.');
    const decoded=Buffer.from(file.content.replace(/\s/g,''),'base64').toString('utf8');
    if(Array.from(decoded).length>limit) throw new Error('Script trop volumineux : limite de '+limit+' caractères.');
    let config; try { config=validateScriptSize(clean(JSON.parse(decoded)),user,visibility); } catch(error) { if(error.message.includes('volumineux')||error.message.includes('Limite')) throw error; throw new Error('Le fichier doit contenir une configuration JSON Lunaria valide'); }
    if(!title||!description) throw new Error('Titre et description obligatoires');
    db.prepare('INSERT INTO scripts(author_id,title,description,type,content,approved,visibility) VALUES(?,?,?,?,?,?,?)')
      .run(user.id,String(title).slice(0,60),String(description).slice(0,300),type==='protect'?'protect':'bot',JSON.stringify(config),visibility==='private'||user.role!=='member'?1:0,visibility);
  });
  route('post', '/scripts/:id/install', (req,user) => {
    if(!db.prepare("SELECT 1 FROM scripts WHERE id=? AND approved=1 AND (visibility='community' OR author_id=?)").get(req.params.id,user.id)) throw new Error('Script indisponible');
    db.prepare('INSERT OR IGNORE INTO installs VALUES(?,?)').run(user.id,req.params.id);
  });
  route('delete', '/scripts/:id/install', (req,user) => db.prepare('DELETE FROM installs WHERE user_id=? AND script_id=?').run(user.id,req.params.id));
  route('post', '/scripts/:id/review', (req,user) => {
    if(user.role==='member') throw new Error('Réservé aux admins');
    db.prepare(req.body?.ok?'UPDATE scripts SET approved=1 WHERE id=?':'DELETE FROM scripts WHERE id=?').run(req.params.id);
  });
  reconnectStoredBots();
}
function reconnectStoredBots() {
  for (const b of db.prepare('SELECT user_id,slot,token FROM bot_slots').all()) {
    let stored=b.token;
    if(stored.split('.').length!==3) { stored=encrypt(stored); db.prepare('UPDATE bot_slots SET token=? WHERE user_id=? AND slot=?').run(stored,b.user_id,b.slot); }
    start(b.user_id,b.slot,stored).catch(()=>console.log('Bot non démarré : '+b.user_id+':'+b.slot));
  }
  for(const u of db.prepare('SELECT id,token FROM users WHERE token IS NOT NULL').all()) {
    const exists=db.prepare('SELECT 1 FROM bot_slots WHERE user_id=? AND slot=1').get(u.id);
    if(!exists) {
      const encrypted=u.token.split('.').length===3?u.token:encrypt(u.token);
      db.prepare('INSERT OR IGNORE INTO bot_slots(user_id,slot,token,created_at) VALUES(?,?,?,?)').run(u.id,1,encrypted,Date.now());
      db.prepare('UPDATE users SET token=NULL WHERE id=?').run(u.id);
      start(u.id,1,encrypted).catch(()=>console.log('Ancien bot non démarré : '+u.id));
    }
  }
}
registerRoutes.reconnectStoredBots = reconnectStoredBots;
registerRoutes.stop = stop;
module.exports = registerRoutes;
