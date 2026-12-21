# Lunaria

Application web Lunaria : comptes, profils, amis, messages privés, scripts de configuration et trois emplacements pour des bots Discord officiels.

## Déploiement sur Render

- Runtime : Node
- Build command : npm install
- Start command : npm start
- Node : version 20 ou supérieure

### Variables d’environnement

- SECRET : secret long et aléatoire utilisé pour chiffrer les jetons des bots. À définir avant le premier démarrage et à conserver identique entre les redémarrages.
- OWNER_PASSWORD : mot de passe initial du compte owner. Il n’est utilisé que lors de la création initiale ; le modifier ensuite dans Render ne réinitialise pas le mot de passe existant.
- DB_PATH : chemin absolu vers la base SQLite sur le disque persistant, par exemple /var/data/lunaria.db.

### Disque persistant

Ajoute un disque persistant Render et utilise son point de montage comme dossier de DB_PATH (par exemple /var/data). Sans disque persistant, les comptes, messages, scripts et associations de bots peuvent être perdus lors d’un redéploiement ou d’un redémarrage selon le type de service.

### Bots Discord

Connecte uniquement des applications bot Discord officielles que tu contrôles. Les jetons sont chiffrés côté serveur. Active l’intent privilégié Message Content dans le portail développeur Discord pour que les commandes et filtres lisent le contenu des messages. Le bot doit aussi avoir les permissions de modération nécessaires pour supprimer des messages.

## Fonctionnalités présentes

- Inscription, connexion et sessions conservées en base.
- Profils et paramètres visuels.
- Amis, demandes d’amitié et messages privés (actualisation après envoi, pas de temps réel).
- Trois emplacements de bots Discord.
- Création de configurations de scripts dans Lunaria.
- Import d’un fichier JSON depuis un dépôt GitHub public.
- Scripts privés ou soumis à validation pour la communauté.
- Filtres de liens, anti-spam simple et commandes de réponse.

## Limites actuelles

L’import GitHub privé et l’écriture/push vers GitHub ne sont pas intégrés. Les messages ne sont pas en temps réel. Les appels audio/vidéo, la présence en direct, les évaluations/avis, favoris, historique de versions, badges temporaires et traduction complète en 50 langues ne sont pas encore implémentés. Les scripts sont des configurations limitées, pas l’exécution de code arbitraire sur le serveur.

## Vérification

Le workflow GitHub Actions vérifie la syntaxe JavaScript et l’initialisation du schéma SQLite. Le endpoint /health confirme que le processus web répond ; il ne remplace pas un test complet des connexions Discord ou des actions utilisateur.

## Vérification email à l'inscription

L'inscription des membres utilise un code à 6 chiffres envoyé par Resend. Dans les variables d'environnement du service Render, configure :

- `RESEND_API_KEY` : clé API Resend.
- `EMAIL_FROM` : expéditeur vérifié dans Resend, par exemple `Lunaria <noreply@ton-domaine.fr>`.
- `EMAIL_CODE_SECRET` : secret aléatoire long réservé au hachage des codes (si absent, `SECRET` est utilisé).

Sans ces variables, l'inscription indique que l'envoi email n'est pas configuré. Le compte owner existant continue de se connecter normalement sans email. Les administrateurs sont créés depuis le compte owner.

Les codes expirent après 10 minutes, sont limités à cinq essais et une nouvelle demande est espacée d'au moins une minute. Les images de profil et bannières sont redimensionnées dans le navigateur avant leur stockage.

## Packs de scripts regroupés

Au démarrage, les anciens scripts par défaut de l'owner sont regroupés et leurs associations sont transférées vers deux packs : **Lunaria Bot** et **Lunaria Protect**. Les scripts personnalisés des autres utilisateurs ne sont pas supprimés. Chaque script accepte au maximum 100 commandes.
