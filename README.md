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
- GITHUB_TOKEN (facultatif) : jeton GitHub limité à la lecture des dépôts nécessaires. Il augmente la limite de requêtes et permet l’accès aux dépôts privés autorisés. Ne le publie jamais dans le code ou dans le chat.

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

L'import depuis GitHub public est disponible pour les configurations compatibles. L'espace de travail GitHub privé et l'écriture/push vers GitHub ne sont pas encore activés dans la version principale. Les messages ne sont pas en temps réel. Les appels audio/vidéo, la présence en direct, les favoris, l'historique de versions, les badges temporaires et la traduction complète en 50 langues ne sont pas encore implémentés. Les évaluations de profils et de scripts sont disponibles. Les scripts Lunaria sont des configurations limitées : le serveur ne doit pas exécuter de code JavaScript arbitraire fourni par les membres.

## Sauvegardes et stockage

Lunaria crée des sauvegardes complètes chiffrées, tente de confirmer leur copie distante dans Supabase et affiche un avertissement si cette copie n'est pas confirmée. Une sauvegarde est tentée après les mutations de données et au démarrage ; une sauvegarde automatique périodique complète ce mécanisme. La fréquence par défaut est de cinq minutes, et l'Owner peut choisir une fréquence plus longue.

Important : Supabase Storage conserve les copies de sauvegarde, mais n'est pas la base de données principale de l'application. La base active reste SQLite. Sur Render, le stockage local du service est éphémère lorsqu'aucun disque persistant n'est monté. Les sauvegardes réduisent le risque de perte, mais ne remplacent pas un stockage primaire persistant. Une migration vers PostgreSQL doit être préparée et vérifiée avant tout basculement de production.

## Vérification

GitHub Actions vérifie la syntaxe JavaScript et exécute un test de régression qui ferme puis rouvre une base SQLite temporaire pour vérifier la persistance des comptes, sessions et scripts, ainsi que l'intégrité de la base. Ces tests n'accèdent pas aux données de production. Le endpoint /health confirme que le processus web répond ; il ne remplace pas un test complet des connexions Discord ou des actions utilisateur.

## Packs de scripts regroupés

Au démarrage, les anciens scripts par défaut de l'owner sont regroupés et leurs associations sont transférées vers deux packs : **Lunaria Bot** et **Lunaria Protect**. Les scripts personnalisés des autres utilisateurs ne sont pas supprimés. Chaque script accepte au maximum 100 commandes.
